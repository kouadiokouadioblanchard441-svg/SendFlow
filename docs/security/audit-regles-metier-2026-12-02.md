# Audit des règles métier et de la sécurité de SendFlow — 2 décembre 2026

Portée : code du dépôt (API `artifacts/api-server`, schéma `lib/db`, migrations SQL), analyses
automatiques locales et tests isolés. Lors du passage initial, aucune donnée réelle n’a été lue ni modifiée, aucun
paiement ni SMS n’a été déclenché, aucun code n’a été transmis à un service externe (Strix Cloud
non utilisé). La base partagée Supabase était en pause : les contrôles en base réelle restent
non vérifiés. Aucune logique métier n’a été modifiée pendant cet audit.

**Mise à jour après restauration de Supabase :** des comptages agrégés et des lectures
de métadonnées ont depuis été effectués sur la base réelle, sans lecture des fiches
personnelles ni écriture. Les résultats actuels et les limites sont détaillés au §9.

## 1. Synthèse

| Priorité | Constat | Statut |
|---|---|---|
| Moyenne | Un dépassement concurrent des réservations payout est bloqué par la base, mais renvoyé au marchand comme une indisponibilité (503) | Corrigé et testé isolément |
| Moyenne | Un paiement LinkFlow encaissé peut rester « incertain » sans crédit si le compte bénéficiaire devient inactif ou non vérifié entre la demande et la confirmation | File administrateur et crédit idempotent corrigés; alertes proactives et preuves fournisseur à valider |
| Moyenne | La vérification d’un versement accepte une réponse fournisseur sans devise ni téléphone | Corrigé et testé isolément |
| Faible | Un versement confirmé par le fournisseur reste « processing » sans alerte si le solde ne couvre plus le débit | Corrigé et testé isolément ; migration de contrainte à appliquer avant déploiement |
| Faible | Dépendances vulnérables : `tar`, `glob`, `minimatch` | Corrigé; audit de dépendances final sans vulnérabilité |
| Info | 7 alertes SAST « critiques » d’injection SQL, 2 moyennes, 1 alerte de confidentialité | Faux positifs (détails §5) |

Aucune vulnérabilité critique ou élevée exploitable n’a été démontrée.

## 2. Cartographie et frontières de confiance

- **Clients (`/api/me/*`)** : session serveur (cookie), PIN/biométrie, quota par IP et par
  compte. Toutes les requêtes de liens de paiement filtrent par `session.userId`
  (`routes/payment-links.ts`).
- **Payeurs publics (`/api/public/payment-links/*`)** : jeton de lien + jeton de suivi haché
  (SHA-256, 64 hex) ; le statut est recalculé côté serveur auprès du fournisseur.
- **Marchands (`/api/v1/*`)** : clés secrètes hachées (`developer-api-security.ts`), portée
  par permission (`payout_read`, `payout_create`), filtrage systématique par `key.userId`,
  clé d’idempotence obligatoire pour les versements.
- **Administrateurs** : chaîne `routes/index.ts` — garde réseau → session → journal d’audit →
  step-up → permission par méthode HTTP ; porte secrète et liste IP dans `app.ts`.
- **Fournisseurs (FeexPay, PayDunya)** : la confirmation n’est jamais acceptée d’un rappel
  seul ; seul un appel de statut authentifié, avec correspondance exacte de référence, montant
  et canal, finalise une opération.
- **Webhooks entrants Resend** : signature Svix vérifiée sur le corps brut ; 503 si la clé
  n’est pas configurée.
- **Base de données** : contraintes CHECK, unicité des clés d’idempotence du grand livre,
  triggers de réservation et de plancher de solde, rôle applicatif sans DDL
  (`scripts/financial-activation/permissions.sql`).

## 3. Règles vérifiées

| Règle | Où elle est imposée | Preuve |
|---|---|---|
| Frais calculés côté serveur (devis transfert, payout, LinkFlow) | `services/transfer-quote.ts`, `payout-policy.ts`, `linkflow-payment-policy.ts` | taux lu en base, borné 0–100 ; tests `test:transfer-quote` (4/4), `test:payout-policy` (8/8) |
| Pas de double crédit LinkFlow | clé `payment:<intent>:credit` unique sur `sf_wallet_ledger`, verrous `FOR UPDATE` intent/tentative/portefeuille | schéma `wallet-ledger.ts` ; `test:finance:isolated` |
| Pas de double débit payout | clé `payout:<id>:debit` unique, transition `processing/uncertain → succeeded` sous verrou | `payout-execution.ts` `settlePayout` |
| Rejeu d’une demande de versement | même clé + même empreinte → même résultat ; empreinte différente → 409 | `preparePayout` |
| Réservations atomiques, pas de dépassement du solde | triggers `sf_payout_reservation_total_guard`, `sf_wallet_reservation_total_apply`, `sf_wallet_reservation_total_floor` | migration `2026-11-09-wallet-reservation-totals.sql`, exécutée deux fois dans la base isolée |
| Plafond mensuel et plafond journalier payout (succès + réservations actives) | recalculés dans la transaction, utilisateur verrouillé | `preparePayout` ; échec fermé si la limite journalière est absente |
| Nombre maximal d’utilisations d’un lien | utilisations réservées à la création de tentative, incrément conditionnel au règlement | `linkflow-payment-execution.ts` |
| Versements inactifs par défaut | `isPayoutExecutionEnabled()` exige le mode live autorisé et les identifiants FeexPay | `payout-policy.ts` |
| Annulation d’un versement | uniquement avant envoi, sous verrous, avec événement d’état | `routes/developer-payouts.ts` |
| Pas de vérification de paiement depuis l’aperçu partagé | `isSharedDatabasePreview()` → 503 | `linkflow-payment-execution.ts` |
| Requêtes SQL paramétrées | test `sql-injection-boundary` | `test:security` |
| Journaux expurgés | sérialiseurs pino | `test:log-safety` |

## 4. Scénarios de contournement examinés

- **Requête falsifiée (montant/frais)** : le client n’envoie que le montant et le choix du
  payeur des frais ; frais, total et montant bénéficiaire sont recalculés.
- **Accès aux données d’autrui** : liens, versements et sessions marchandes filtrés par
  propriétaire ; un identifiant étranger renvoie 404. Le curseur de pagination est aussi
  restreint au propriétaire.
- **Appels concurrents** : verrous ligne + triggers. Le cas de deux versements simultanés
  qui dépassent ensemble le solde est rejeté par la base (voir constat M1 pour la réponse).
- **Rejeu** : clés d’idempotence uniques (grand livre, transactions, tentatives) ; signature
  Svix avec horodatage pour Resend.
- **Faux rappel fournisseur** : sans effet, la finalisation passe par un appel de statut
  authentifié.

## 5. Constats détaillés

### M1 — Erreur 503 au lieu d’un refus explicite en cas de dépassement concurrent
Le défaut initial est corrigé : `preparePayout` recalcule les réservations après verrouillage
du compte et du portefeuille. La violation précise `23514 Insufficient unreserved wallet funds`
est convertie en refus HTTP 422, avec un message expliquant que des fonds peuvent déjà être
réservés. Le contrôle concurrence/refus est couvert par le test financier isolé.

### M2 — Paiement encaissé laissé « incertain »
`retryWalletSettlement` passe l’intent en `uncertain` si, au moment du règlement, le compte
n’est plus actif, le téléphone n’est plus vérifié, le portefeuille est inactif, ou si le
plafond d’utilisation est atteint. L’argent est encaissé sans crédit.
**Correction** : la file d’administration liste maintenant les paiements LinkFlow dont la
confirmation fournisseur est réussie, mais dont le crédit reste en attente. L’administrateur
peut créditer le montant net exact une seule fois; l’écriture du portefeuille, l’intent,
la transaction et l’audit sont atomiques. Le plafond d’utilisations n’est jamais dépassé.
Les dossiers sans portefeuille ou avec une devise incohérente restent visibles et bloqués.
Conformément à la décision produit, aucun remboursement n’est proposé. Aucun fournisseur réel
ni aucune base Supabase n’a été modifié ou sollicité pour valider ce parcours.

### M3 — Champs facultatifs dans la preuve de versement
Le téléphone doit maintenant correspondre exactement au numéro bénéficiaire normalisé.
La réponse de statut FeexPay v2 documentée ne fournit pas la devise : son absence n’est
acceptée que pour le canal XOF choisi côté serveur; une autre devise est refusée. Les cas
sans téléphone, avec téléphone différent, et sans devise sur un canal XOF sont testés.

### F1 — Versement confirmé sans débit
Si le fournisseur confirme mais que le solde ne couvre pas le débit, le versement passe
maintenant à `uncertain`, conserve sa réservation, enregistre l’événement et déclenche une
alerte dans le panneau administrateur; aucun reçu final ni débit n’est écrit. Une nouvelle
vérification authentifiée peut finaliser une seule fois le versement quand le solde le permet.
La contrainte SQL autorise ce code d’alerte via la migration additive
`2026-12-03-payout-settlement-reconciliation.sql`. Cette migration n’a pas été exécutée sur
Supabase et doit être appliquée après validation de la cible, avant le déploiement du code.

### F2 — Dépendances
Versions signalées lors de l’audit initial :
- `tar@7.5.22`, `glob@14.0.3`, `minimatch@11.0.3` via `@capacitor/cli` (dépendance de
  développement de `artifacts/sendflow`) : pas exécutés en production.
- `minimatch@11.0.3` via `archiver → readdir-glob` dans l’API : utilisé seulement pour
  générer des archives ZIP d’identité, sans motif fourni par l’utilisateur.
**Correction appliquée** : overrides pnpm vers `minimatch` 11.0.8, `glob` 14.0.6 et
`tar` 8.0.2. L’audit final rapporte zéro vulnérabilité de dépendance. La version 7.5.24
de `tar` laissait encore des avis élevés ouverts; le passage à 8.0.2 a donc été conservé
après vérification de l’outil d’extraction utilisé par Capacitor.
L’export ZIP d’identité utilise maintenant l’API ESM `ZipArchive` compatible avec
`archiver` 8.0.0. Typecheck, build API, build Capacitor, extraction d’archive Capacitor,
tests d’identité et test smoke ZIP passent.

### Faux positifs SAST et confidentialité
- `scripts/developer-integrations-migration.mjs` l. 237–273 : `migrationSql` est une constante
  du script ; les seules valeurs dynamiques sont passées en paramètres.
- `src/lib/admin-auth-crypto.ts:94` : HMAC-SHA1 imposé par la norme TOTP (RFC 6238).
- `src/routes/developer-payouts.ts:187` : en-tête `Location` construit avec un UUID généré
  par le serveur, pas une redirection ouverte.
- `src/lib/log-safety.test.mjs:20` : faux secrets utilisés pour tester l’expurgation.

## 6. Tests et analyses exécutés

| Commande | Résultat |
|---|---|
| `test:security` | 49/49 |
| `test:auth` | 52/52 |
| `test:transfer-quote` | 4/4 |
| `test:payout-policy` | 8/8 |
| `test:body-parser-security` | 7/7 |
| `test:sensitive-data-crypto` | 17/17 |
| `test:log-safety` | 3/3 |
| `test:wallet-integrity` | 3/3 |
| `test:finance:isolated` (PostgreSQL jetable, socket privé) | 45/45 |
| `test:payment-links:isolated` | 14/14 |
| `test:identity-verification` | 13/13 |
| `test:payment-structures` | 27/27 |
| `test:routes:isolated` | 279/280, 1 ignoré (distribution Plesk absente) |
| Audit de dépendances, SAST, analyse de confidentialité | voir §5 |

## 7. Points non vérifiés

- Équivalence complète de la base Supabase avec le schéma (triggers installés, rôles, droits,
  données de limites) : les lectures de métadonnées sont résumées au §9, mais aucun scénario
  financier n’a été exécuté sur la base réelle.
- Comportement réel des API FeexPay/PayDunya (format exact des réponses de statut).
- Test d’intrusion dynamique (Strix) : non lancé sans votre accord, car il nécessite soit un
  envoi du code à un service externe, soit l’exécution d’agents contre l’application.
- Fonctionnement de la configuration Plesk en production.

## 8. Corrections recommandées (ordre)

1. M1, M3 et F1 sont corrigés dans le code et couverts par les tests isolés; appliquer la
   migration payout ciblée à Supabase après confirmation explicite de la base cible.
2. M2 — crédit administrateur LinkFlow implémenté et testé en PostgreSQL isolé; alerte proactive
   et vérification avec les réponses réelles des fournisseurs restent à valider séparément.
3. F2 — corrigé; l’audit de dépendances final ne signale plus de vulnérabilité.
4. Rejouer les contrôles de schéma en lecture seule sur la base réelle.

## 9. Vérification après restauration de Supabase

### Connexion et données présentes

- La connexion réelle a répondu aux requêtes de lecture. Le socket du client PostgreSQL
  est chiffré en **TLS 1.3**, avec certificat accepté (`authorized=true`, aucune erreur
  de vérification). Le résultat `ssl=false` de `pg_stat_ssl` décrit le segment vu par
  PostgreSQL ; il ne contredit pas la vérification TLS du socket côté application.
- Les 67 tables SendFlow attendues sont présentes. Cela ne constitue pas une comparaison
  exhaustive de chaque colonne, index, contrainte ou définition de trigger.
- Les 23 tables comptées sont vides : utilisateurs, identifiants et sessions clients,
  identifiants et sessions super-administrateur, anciennes sessions et autorisations
  administrateur, portefeuilles, grand livre, réservations et leurs totaux, transactions,
  intentions/tentatives/confirmations de paiement, liens et paiements LinkFlow,
  demandes et tentatives de versement, clés API, accès d’aperçu et dossiers/fichiers d’identité.
  Ces comptages ne signifient pas que toutes les tables de configuration sont vides.
- Aucun compte client ou administrateur n’est donc présent dans les tables contrôlées.
  La recherche ciblée n’a pas trouvé de compte de démonstration créé automatiquement.
  Le provisionnement d’un compte d’aperçu est une commande opérateur explicite, protégée
  par des conditions d’environnement et des identifiants fournis via secrets.

### Frontière navigateur / serveur

- Aucun client Supabase ni chaîne de connexion PostgreSQL n’a été trouvé dans
  `artifacts/sendflow/src`. Le contrôle des frontières de secrets a examiné 1 351 fichiers
  texte et n’a signalé aucune occurrence interdite.
- Les marqueurs de PIN et autres états du navigateur ne valent pas autorisation.
  Les accès privés contrôlés utilisent la session serveur et, lorsque requis, son
  déverrouillage PIN ; les filtres de propriétaire viennent de cette session.
- Modifier l’affichage de son propre navigateur reste toujours possible. L’objectif
  vérifié est qu’une telle modification ne puisse pas changer les autorisations,
  prix, soldes ou données d’un autre utilisateur sur le serveur.
- Certaines actions client restent prévues par le produit, notamment la modification de
  son propre profil et de ses préférences via l’API. Elles ne constituent pas un accès
  direct à la base et ne sont pas des opérations administrateur.

### Protections et droits SQL constatés

- RLS est activé sur **67/67 tables**, sans politique permissive définie et sans
  `FORCE ROW LEVEL SECURITY`. Les rôles `anon` et `authenticated` ne possèdent ni
  privilège superutilisateur ni `BYPASSRLS` ; les accès aux lignes sont donc refusés
  par défaut dans ce contexte.
- Aucun droit SELECT/INSERT/UPDATE/DELETE n’est attribué au pseudo-rôle `PUBLIC`.
  En revanche, `anon`, `authenticated` et `service_role` possèdent ces droits sur les
  67 tables ; RLS reste nécessaire pour bloquer les accès aux lignes des deux premiers.
- **Durcissement nécessaire :** `anon` et `authenticated` possèdent également
  `TRUNCATE` sur **67/67 tables**. RLS ne s’applique pas à `TRUNCATE`. Ce droit SQL
  excessif doit être retiré dans une intervention autorisée. Aucune capacité d’appel
  depuis un navigateur ou un RPC exposé n’a été démontrée pendant ce contrôle ; il ne
  faut pas confondre permission SQL et exploit distant prouvé.
- **Moindre privilège non respecté par la connexion serveur :** son rôle n’est pas
  superutilisateur, mais possède `BYPASSRLS`, l’accès propriétaire aux 67 tables et
  le droit de créer dans `public`. Les gardes applicatives restent donc essentielles.
  La cible recommandée est un rôle d’exécution dédié, sans propriété ni DDL, distinct
  du rôle de migration, avec des permissions explicitement compatibles avec les
  traitements financiers. Aucun rôle n’a été changé.
- Les triggers de garde des intentions de paiement, de réservations paiement/payout,
  de plancher de portefeuille, d’immutabilité du grand livre et de protection des
  transactions figurent dans le catalogue réel des six tables financières examinées.
  Leur présence n’est pas une preuve d’équivalence complète avec les migrations ni
  de fonctionnement sous tous les rôles : les tests de mutation sont restés isolés.
- Les trois fonctions `SECURITY DEFINER` publiques examinées renvoient un type
  `trigger` ou `event_trigger`, avec `search_path=pg_catalog` : l’autorisation EXECUTE
  publique constatée n’établit pas un RPC SQL ordinaire permettant de les appeler.
  Aucun contournement de RLS n’a été démontré par ces fonctions.

### Tests rejoués

| Vérification | Résultat |
|---|---|
| Routes et contrôles d’accès isolés | 279 réussis, 1 ignoré (distribution Plesk absente) |
| Prérequis CSRF et proxy de fichiers de la commande routes | 14/14 |
| Authentification | 52/52 |
| Sécurité | 49/49 |
| Finance avec PostgreSQL temporaire | 45/45, dont refus de solde réservé et rapprochements de versement et LinkFlow |
| LinkFlow avec PostgreSQL temporaire | 14/14 |
| Frontières des secrets | 16/16 |
| Journaux expurgés | 3/3 |
| Recherche de secrets interdits | 0 résultat sur 1 351 fichiers texte |

Les tests isolés ont notamment exercé le refus d’accès aux transactions d’autrui,
la séparation des listes et curseurs LinkFlow, les faux rôles administrateur,
les frais falsifiés, les réservations concurrentes et l’idempotence.
Les suites se recouvrent : leurs nombres ne sont pas un total de scénarios uniques.

### Conclusion et limites actuelles

Les contrôles exécutés n’ont pas démontré de contournement interutilisateur ni de
modification de solde par un simple état navigateur. Ce n’est pas une garantie
d’absence de faille. M2 dispose maintenant d’un rapprochement administrateur avec
crédit idempotent, sans remboursement; l’alerte proactive et la validation fournisseur
réelle restent hors de ce changement. Les permissions SQL excessives restent à corriger;
M1 et M3 sont corrigés dans le code, tandis que F1 nécessite encore l’application de
sa migration ciblée à Supabase. F2 est corrigé dans le code et le package Plesk a été
reconstruit; aucune publication en production n’a été effectuée.
Les paiements réels, SMS, connexions client réelles, production Plesk, réponses fournisseurs,
exposition RPC complète et audit exhaustif du schéma réel n’ont pas été validés ici.
Aucun droit SQL, compte, solde ni paramètre TLS n’a été modifié; le code applicatif de M2
a été mis à jour et vérifié uniquement avec PostgreSQL isolé.
