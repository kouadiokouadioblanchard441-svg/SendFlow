import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListAdminLinkFlowReconciliationQueryKey,
  useCreditAdminLinkFlowReconciliation,
  useListAdminLinkFlowReconciliation,
} from "@workspace/api-client-react";
import type { AdminLinkFlowReconciliationItem } from "@workspace/api-client-react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { getSafeApiErrorCopy } from "@/lib/safe-api-error";

const pageSize = 20;

function formatMoney(amountMinor: number, currency: "XOF" | "XAF") {
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(amountMinor);
}

function formatDate(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("fr-FR", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function blockerCopy(item: AdminLinkFlowReconciliationItem) {
  switch (item.blocker) {
    case "merchant_inactive":
      return "Compte suspendu ou supprimé. Le crédit restera dans son portefeuille, mais l’accès reste bloqué.";
    case "phone_unverified":
      return "Numéro non vérifié. Vérifiez l’identité du compte avant de confirmer le crédit.";
    case "wallet_inactive":
      return "Portefeuille verrouillé ou fermé. Le crédit sera comptabilisé, sans réactiver le portefeuille.";
    case "link_limit_reached":
      return "Nombre maximal d’utilisations atteint. Le compteur du lien restera à son maximum.";
    case "wallet_currency_mismatch":
      return "La devise du portefeuille ne correspond pas au paiement. Le crédit est bloqué et le cas reste suivi.";
    case "wallet_missing":
      return "Aucun portefeuille n’est disponible. Le paiement reste suivi, sans crédit automatique.";
    default:
      return "La preuve de paiement est confirmée. Vérifiez le dossier avant de valider le crédit.";
  }
}

function canCredit(item: AdminLinkFlowReconciliationItem) {
  return item.blocker !== "wallet_currency_mismatch" && item.blocker !== "wallet_missing";
}

export default function AdminLinkFlowReconciliationPage() {
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<AdminLinkFlowReconciliationItem | null>(null);
  const [reason, setReason] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [feedback, setFeedback] = useState("");
  const queryClient = useQueryClient();
  const listQuery = useListAdminLinkFlowReconciliation({ page, pageSize });
  const creditMutation = useCreditAdminLinkFlowReconciliation();
  const totalPages = Math.max(1, Math.ceil((listQuery.data?.total ?? 0) / pageSize));

  const closeDialog = (open: boolean) => {
    if (open || creditMutation.isPending) return;
    setTarget(null);
    setReason("");
    setConfirmation("");
    setMutationError("");
  };

  const openCreditDialog = (item: AdminLinkFlowReconciliationItem) => {
    setTarget(item);
    setReason("");
    setConfirmation("");
    setMutationError("");
    setFeedback("");
  };

  const submitCredit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target || !canCredit(target) || reason.trim().length < 10 || confirmation !== "CREDITER") return;
    setMutationError("");
    creditMutation.mutate(
      {
        paymentIntentId: target.paymentIntentId,
        data: { reason: reason.trim(), confirmation: "CREDITER" },
      },
      {
        onSuccess: async (result) => {
          await queryClient.invalidateQueries({
            queryKey: getListAdminLinkFlowReconciliationQueryKey(),
          });
          setTarget(null);
          setReason("");
          setConfirmation("");
          setFeedback(result.duplicate
            ? `Le paiement ${target.reference} était déjà crédité. Aucun second mouvement n’a été créé.`
            : `Le portefeuille a été crédité de ${formatMoney(result.creditMinor, result.currency)} pour ${target.reference}.`);
        },
        onError: (error) => setMutationError(getSafeApiErrorCopy(error).message),
      },
    );
  };

  return (
    <div className="space-y-6" data-testid="content-admin-linkflow-reconciliation">
      <div className="sendflow-admin-page-intro">
        <div>
          <p className="sendflow-admin-overline">Rapprochement financier</p>
          <h2 data-testid="heading-admin-linkflow-reconciliation">Paiements LinkFlow à créditer</h2>
          <p className="sendflow-admin-subtitle">
            Paiements dont l’encaissement est confirmé par le fournisseur, mais dont le portefeuille n’a pas encore été crédité.
          </p>
        </div>
        <div className="sendflow-admin-readonly-chip"><Wallet className="size-4" /> Crédit contrôlé côté serveur</div>
      </div>

      <Alert variant="destructive" data-testid="alert-linkflow-no-refunds">
        <AlertTriangle className="size-4" />
        <AlertTitle>Aucun remboursement n’est proposé</AlertTitle>
        <AlertDescription>
          Les cas restent dans cette liste jusqu’à un crédit autorisé. Le montant et la devise sont lus depuis la preuve enregistrée côté serveur.
        </AlertDescription>
      </Alert>

      {feedback && (
        <Alert data-testid="alert-linkflow-reconciliation-feedback">
          <CheckCircle2 className="size-4" />
          <AlertTitle>Rapprochement enregistré</AlertTitle>
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Encaissements confirmés sans crédit</CardTitle>
          <CardDescription>
            Les montants affichés ne sont pas modifiables. Les dossiers sans portefeuille ou avec une devise incohérente restent bloqués et visibles.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {listQuery.isLoading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Chargement des paiements à rapprocher…</p>
          ) : listQuery.isError ? (
            <div className="space-y-3 py-6 text-center">
              <p className="text-sm text-destructive">{getSafeApiErrorCopy(listQuery.error).message}</p>
              <Button variant="outline" onClick={() => void listQuery.refetch()} data-testid="button-retry-linkflow-reconciliation">
                <RefreshCw className="mr-2 size-4" /> Réessayer
              </Button>
            </div>
          ) : listQuery.data?.items.length === 0 ? (
            <div className="py-10 text-center">
              <CheckCircle2 className="mx-auto mb-3 size-8 text-emerald-600" />
              <p className="font-medium">Aucun paiement confirmé en attente de crédit.</p>
              <p className="mt-1 text-sm text-muted-foreground">La liste est lue depuis les paiements et preuves enregistrés.</p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Référence</TableHead>
                      <TableHead>Marchand / lien</TableHead>
                      <TableHead>Montant reçu</TableHead>
                      <TableHead>À créditer</TableHead>
                      <TableHead>État à examiner</TableHead>
                      <TableHead>Date</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {listQuery.data?.items.map((item) => (
                      <TableRow key={item.paymentIntentId} data-testid={`row-linkflow-reconciliation-${item.paymentIntentId}`}>
                        <TableCell className="font-mono text-xs">{item.reference}</TableCell>
                        <TableCell>
                          <div className="font-medium">{item.merchantName}</div>
                          <div className="text-xs text-muted-foreground">
                            {item.paymentLinkName ?? "Lien sans nom"} · {item.providerCode}
                          </div>
                          <div className="text-xs text-muted-foreground">Compte : {item.merchantUserId}</div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {formatMoney(item.amountMinor, item.currency)}
                          <div className="text-xs text-muted-foreground">Frais : {formatMoney(item.feeMinor, item.currency)}</div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap font-semibold">
                          {formatMoney(item.creditMinor, item.currency)}
                        </TableCell>
                        <TableCell className="min-w-64">
                          <Badge variant={item.blocker === "review_required" ? "outline" : "secondary"}>
                            {item.blocker.replaceAll("_", " ")}
                          </Badge>
                          <p className="mt-1 text-xs text-muted-foreground">{blockerCopy(item)}</p>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-sm">{formatDate(item.createdAt)}</TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            onClick={() => openCreditDialog(item)}
                            disabled={!canCredit(item)}
                            data-testid={`button-credit-linkflow-${item.paymentIntentId}`}
                          >
                            Décider le crédit
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <div className="mt-4 flex items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">
                  {listQuery.data?.total ?? 0} dossier(s) · Page {page} sur {totalPages}
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                    disabled={page <= 1 || listQuery.isFetching}
                    data-testid="button-linkflow-reconciliation-previous"
                  >
                    <ChevronLeft className="mr-1 size-4" /> Précédente
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                    disabled={page >= totalPages || listQuery.isFetching}
                    data-testid="button-linkflow-reconciliation-next"
                  >
                    Suivante <ChevronRight className="ml-1 size-4" />
                  </Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Dialog open={Boolean(target)} onOpenChange={closeDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirmer le crédit LinkFlow</DialogTitle>
            <DialogDescription>
              Le serveur créditera une seule fois {target ? formatMoney(target.creditMinor, target.currency) : "le montant confirmé"} au compte du marchand.
              Aucun remboursement ne sera déclenché.
            </DialogDescription>
          </DialogHeader>
          {target && (
            <form className="space-y-4" onSubmit={submitCredit} data-testid="form-linkflow-credit-confirmation">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
                <p><strong>Référence :</strong> {target.reference}</p>
                <p><strong>Compte :</strong> {target.merchantUserId}</p>
                <p><strong>Contrôle :</strong> {blockerCopy(target)}</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="linkflow-credit-reason">Motif de la décision</Label>
                <Textarea
                  id="linkflow-credit-reason"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  minLength={10}
                  maxLength={500}
                  required
                  placeholder="Expliquez pourquoi le crédit est autorisé."
                  data-testid="input-linkflow-credit-reason"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="linkflow-credit-confirmation">Saisissez CREDITER pour confirmer</Label>
                <Input
                  id="linkflow-credit-confirmation"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  autoComplete="off"
                  required
                  data-testid="input-linkflow-credit-confirmation"
                />
              </div>
              {mutationError && <p role="alert" className="text-sm text-destructive">{mutationError}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => closeDialog(false)} disabled={creditMutation.isPending}>
                  Annuler
                </Button>
                <Button
                  type="submit"
                  disabled={
                    creditMutation.isPending
                    || !canCredit(target)
                    || reason.trim().length < 10
                    || confirmation !== "CREDITER"
                  }
                  data-testid="button-confirm-linkflow-credit"
                >
                  {creditMutation.isPending ? "Enregistrement…" : "Créditer le portefeuille"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
