import { FastifyInstance } from "fastify";
import { FinancialRepository } from "./financial.repository";
import { BillingType, FinancialCharge, FinancialSettings, FinancialSummary, SETTLEMENT_DAYS, UnbilledSession } from "./financial.types";
import { sendChargeEmail } from "../../services/emailService";
import { buildPixPayload } from "../../lib/pix";
import {
  createAsaasCustomer,
  updateAsaasCustomer,
  createAsaasPayment,
  getAsaasPixQrCode,
  cancelAsaasPayment,
  createAsaasTransfer,
} from "../../services/asaasService";

function mapPixKeyType(type: string): "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP" {
  const map: Record<string, "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP"> = {
    cpf:    "CPF",
    cnpj:   "CNPJ",
    email:  "EMAIL",
    phone:  "PHONE",
    random: "EVP",
  };
  return map[type] ?? "EVP";
}

export class FinancialService {
  private readonly repository: FinancialRepository;

  constructor(private readonly fastify: FastifyInstance) {
    this.repository = new FinancialRepository(fastify.supabaseAdmin);
  }

  async getSettings(psychologistId: string): Promise<FinancialSettings | null> {
    return this.repository.findSettings(psychologistId);
  }

  async saveSettings(
    psychologistId: string,
    payload: Omit<FinancialSettings, "id" | "psychologist_id" | "created_at" | "updated_at">,
  ): Promise<FinancialSettings> {
    return this.repository.upsertSettings(psychologistId, payload);
  }

  async listCharges(
    psychologistId: string,
    filters: { status?: string; patientId?: string; from?: string; to?: string },
  ): Promise<FinancialCharge[]> {
    return this.repository.listCharges(psychologistId, filters);
  }

  async createCharge(
    psychologistId: string,
    payload: Pick<FinancialCharge, "patient_id" | "session_id" | "amount" | "description" | "due_date" | "notes"> & { billing_type?: BillingType },
  ): Promise<FinancialCharge & { asaas_error?: string }> {
    if (Number(payload.amount) < 5) {
      throw this.fastify.httpErrors.badRequest("O valor mínimo para cobranças via Asaas é R$ 5,00.");
    }

    const charge = await this.repository.createCharge(psychologistId, {
      ...payload,
      billing_type: payload.billing_type ?? null,
    });

    try {
      await this.createAsaasPaymentAsync(charge.id, payload);
    } catch (err: any) {
      this.fastify.log.error({ err }, "[asaas] Falha ao criar pagamento no Asaas");
      return { ...charge, asaas_error: err?.message ?? "Erro ao criar pagamento no Asaas" };
    }

    const created = (await this.repository.findChargeById(charge.id, psychologistId)) ?? charge;

    this.sendChargeEmail(charge.id, psychologistId).catch((err) => {
      this.fastify.log.warn({ err }, "[financial] Falha ao enviar email automático de cobrança");
    });

    return created;
  }

  private async createAsaasPaymentAsync(
    chargeId: string,
    payload: Pick<FinancialCharge, "patient_id" | "amount" | "description" | "due_date"> & { billing_type?: BillingType },
  ) {
    const patient = await this.repository.findPatientBasic(payload.patient_id);
    if (!patient) return;

    if (!patient.cpf) {
      throw new Error("Paciente sem CPF cadastrado. Adicione o CPF do paciente antes de cobrar via Asaas.");
    }

    const cpfCnpj = patient.cpf.replace(/\D/g, "");

    const resolveCustomerId = async (): Promise<string> => {
      const existing = await this.repository.findPatientAsaasCustomerId(payload.patient_id);
      if (!existing) {
        const id = await createAsaasCustomer({ name: patient.full_name, email: patient.email || undefined, cpfCnpj });
        await this.repository.savePatientAsaasCustomerId(payload.patient_id, id);
        return id;
      }
      await updateAsaasCustomer(existing, { cpfCnpj }).catch((err) => {
        this.fastify.log.warn({ err }, "[asaas] falha ao atualizar cliente (ignorado)");
      });
      return existing;
    };

    let customerId = await resolveCustomerId();

    const dueDate = payload.due_date
      ? payload.due_date.slice(0, 10)
      : new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    let payment;
    try {
      payment = await createAsaasPayment({
        customer:    customerId,
        value:       Number(payload.amount),
        dueDate,
        description: payload.description ?? undefined,
        billingType: payload.billing_type,
      });
    } catch (err: any) {
      // Cliente foi removido no Asaas — limpa o ID stale e recria
      if (err?.message?.includes("removido") || err?.message?.includes("removed")) {
        this.fastify.log.warn({ patientId: payload.patient_id }, "[asaas] cliente removido, recriando");
        await this.repository.savePatientAsaasCustomerId(payload.patient_id, "");
        customerId = await createAsaasCustomer({ name: patient.full_name, email: patient.email || undefined, cpfCnpj });
        await this.repository.savePatientAsaasCustomerId(payload.patient_id, customerId);
        payment = await createAsaasPayment({
          customer:    customerId,
          value:       Number(payload.amount),
          dueDate,
          description: payload.description ?? undefined,
          billingType: payload.billing_type,
        });
      } else {
        throw err;
      }
    }

    this.fastify.log.info({ chargeId, asaasPaymentId: payment.id }, "[asaas] pagamento criado");
    await this.repository.updateChargeAsaasPaymentId(chargeId, payment.id, payment.invoiceUrl);
  }

  async updateStatus(id: string, psychologistId: string, status: string): Promise<FinancialCharge> {
    const validStatuses = ["pending", "paid", "overdue", "cancelled"];
    if (!validStatuses.includes(status)) {
      throw this.fastify.httpErrors.badRequest("Status inválido");
    }

    const charge = await this.repository.findChargeById(id, psychologistId);

    if (status === "cancelled" && charge?.asaas_payment_id) {
      cancelAsaasPayment(charge.asaas_payment_id).catch((err) => {
        this.fastify.log.warn({ err }, "[asaas] Falha ao cancelar pagamento no Asaas");
      });
    }

    return this.repository.updateStatus(id, psychologistId, status);
  }

  async getUnbilledSessions(patientId: string, psychologistId: string): Promise<UnbilledSession[]> {
    return this.repository.findUnbilledSessions(patientId, psychologistId);
  }

  async closePeriod(
    psychologistId: string,
    patientId: string,
    sessionIds: string[],
    sessionValue: number,
    description: string,
    billingType?: BillingType,
  ): Promise<FinancialCharge & { asaas_error?: string }> {
    if (!sessionIds.length) throw this.fastify.httpErrors.badRequest("Selecione ao menos uma sessão");
    const amount = Number((sessionValue * sessionIds.length).toFixed(2));

    if (amount < 5) {
      throw this.fastify.httpErrors.badRequest("O valor mínimo para cobranças via Asaas é R$ 5,00.");
    }

    const charge = await this.repository.closePeriod({ psychologistId, patientId, sessionIds, amount, description, billingType });

    try {
      await this.createAsaasPaymentAsync(charge.id, {
        patient_id:   charge.patient_id,
        amount:       charge.amount,
        description:  charge.description,
        due_date:     charge.due_date,
        billing_type: billingType,
      });
    } catch (err: any) {
      this.fastify.log.error({ err }, "[asaas] Falha ao criar pagamento no Asaas via closePeriod");
      return { ...charge, asaas_error: err?.message ?? "Erro ao criar pagamento no Asaas" };
    }

    const created = (await this.repository.findChargeById(charge.id, psychologistId)) ?? charge;

    this.sendChargeEmail(charge.id, psychologistId).catch((err) => {
      this.fastify.log.warn({ err }, "[financial] Falha ao enviar email automático de cobrança via closePeriod");
    });

    return created;
  }

  async getPublicCharge(id: string) {
    const charge = await this.repository.findPublicCharge(id);

    if (!charge) throw this.fastify.httpErrors.notFound("Cobrança não encontrada");
    if (charge.status === "cancelled") throw this.fastify.httpErrors.gone("Esta cobrança foi cancelada");
    if (charge.status === "paid")      throw this.fastify.httpErrors.gone("Esta cobrança já foi paga");

    if ((charge as any).asaas_invoice_url) {
      const settings = await this.repository.findSettings(charge.psychologist_id);
      return {
        amount:       Number(charge.amount),
        description:  charge.description,
        due_date:     charge.due_date,
        status:       charge.status,
        psychologist: settings?.beneficiary_name ?? "",
        invoice_url:  (charge as any).asaas_invoice_url,
      };
    }

    if (charge.asaas_payment_id) {
      try {
        const pix = await getAsaasPixQrCode(charge.asaas_payment_id);
        const settings = await this.repository.findSettings(charge.psychologist_id);
        return {
          amount:       Number(charge.amount),
          description:  charge.description,
          due_date:     charge.due_date,
          status:       charge.status,
          psychologist: settings?.beneficiary_name ?? "",
          pix_payload:  pix.payload,
          pix_qr_image: pix.encodedImage,
        };
      } catch (err) {
        this.fastify.log.warn({ err }, "[asaas] Falha ao buscar QR do Asaas, usando fallback PIX manual");
      }
    }

    const settings = await this.repository.findSettings(charge.psychologist_id);
    if (!settings?.pix_key) throw this.fastify.httpErrors.badRequest("Configuração PIX indisponível");

    return {
      amount:       Number(charge.amount),
      description:  charge.description,
      due_date:     charge.due_date,
      status:       charge.status,
      psychologist: settings.beneficiary_name,
      pix_payload:  buildPixPayload({
        pixKey:       settings.pix_key,
        merchantName: settings.beneficiary_name,
        amount:       Number(charge.amount),
      }),
    };
  }

  async syncChargeWithAsaas(chargeId: string, psychologistId: string) {
    const charge = await this.repository.findChargeById(chargeId, psychologistId);
    if (!charge) throw this.fastify.httpErrors.notFound("Cobrança não encontrada");
    if (charge.asaas_payment_id) return { already_synced: true, asaas_payment_id: charge.asaas_payment_id };

    await this.createAsaasPaymentAsync(chargeId, {
      patient_id:  charge.patient_id,
      amount:      charge.amount,
      description: charge.description,
      due_date:    charge.due_date,
    });

    const updated = await this.repository.findChargeById(chargeId, psychologistId);
    return { asaas_payment_id: updated?.asaas_payment_id ?? null };
  }

  async findChargeByAsaasPaymentId(asaasPaymentId: string) {
    return this.repository.findChargeByAsaasPaymentId(asaasPaymentId);
  }

  async updateStatusById(chargeId: string, status: string): Promise<void> {
    const paidAt = status === "paid" ? new Date().toISOString() : null;
    await this.repository.updateStatusById(chargeId, status, paidAt);
  }

  async getSummary(psychologistId: string, month?: string): Promise<FinancialSummary> {
    return this.repository.getSummary(psychologistId, month);
  }

  async sendChargeEmail(chargeId: string, psychologistId: string): Promise<void> {
    const [charge, settings] = await Promise.all([
      this.repository.findChargeById(chargeId, psychologistId),
      this.repository.findSettings(psychologistId),
    ]);

    if (!charge) throw this.fastify.httpErrors.notFound("Cobrança não encontrada");
    if (!charge.patient?.email) throw this.fastify.httpErrors.badRequest("Paciente sem e-mail cadastrado");

    const emailParams: Parameters<typeof sendChargeEmail>[0] = {
      patientName:      charge.patient.full_name,
      patientEmail:     charge.patient.email,
      psychologistName: settings?.beneficiary_name ?? "",
      amount:           Number(charge.amount),
      description:      charge.description,
      dueDate:          charge.due_date,
      chargeId,
    };

    if ((charge as any).asaas_invoice_url) {
      emailParams.invoiceUrl = (charge as any).asaas_invoice_url;
    } else if (charge.asaas_payment_id) {
      try {
        const pix = await getAsaasPixQrCode(charge.asaas_payment_id);
        emailParams.asaasPixPayload = pix.payload;
        emailParams.asaasQrBase64  = pix.encodedImage;
      } catch (err) {
        this.fastify.log.warn({ err }, "[asaas] Falha ao buscar QR para email, usando fallback PIX manual");
      }
    }

    if (!emailParams.asaasPixPayload) {
      if (!settings?.pix_key) throw this.fastify.httpErrors.badRequest("Configure sua chave PIX antes de enviar cobranças");
      emailParams.pixKey          = settings.pix_key;
      emailParams.beneficiaryName = settings.beneficiary_name;
    }

    await sendChargeEmail(emailParams);
  }

  // ── Repasse automático ────────────────────────────────────────────────────────

  async processPendingTransfers(): Promise<void> {
    if (!process.env.ASAAS_MASTER_KEY) {
      this.fastify.log.warn("[repasse] ASAAS_MASTER_KEY não configurada, pulando job");
      return;
    }

    const platformFeePercent = Number(process.env.PLATFORM_FEE_PERCENT ?? 0);
    const candidates = await this.repository.findPendingTransferCandidates();
    const now = new Date();

    const eligible = candidates.filter((charge) => {
      const settlementDays = SETTLEMENT_DAYS[charge.billing_type ?? "PIX"];
      const availableAt = new Date(charge.paid_at);
      availableAt.setDate(availableAt.getDate() + settlementDays);
      return availableAt <= now;
    });
    if (!eligible.length) return;

    // Reivindica atomicamente antes de chamar o Asaas — se outro disparo do job
    // (outro agendador, outra réplica) já claimou a mesma cobrança, ela não volta aqui.
    const claimedIds = await this.repository.claimTransfers(eligible.map((c) => c.id));
    const pending = eligible.filter((c) => claimedIds.has(c.id));

    for (const charge of pending) {
      const settings = await this.repository.findSettings(charge.psychologist_id);
      if (!settings?.pix_key) {
        this.fastify.log.warn({ chargeId: charge.id }, "[repasse] Psicólogo sem chave PIX, pulando");
        await this.repository.releaseTransferClaim(charge.id);
        continue;
      }

      // Taxas fixas do Asaas por método (independem do valor)
      // Mensageria desabilitada no painel Asaas — sistema próprio envia notificações
      const asaasFees: Record<string, number> = {
        PIX:       0.99,
        BOLETO:    3.49,
        UNDEFINED: 0.99,
      };
      const asaasFee = asaasFees[charge.billing_type ?? "PIX"] ?? 1.98;
      const platformFee = Number(charge.amount) * platformFeePercent / 100;
      const transferAmount = Number((Number(charge.amount) - asaasFee - platformFee).toFixed(2));
      if (transferAmount <= 0) {
        await this.repository.releaseTransferClaim(charge.id);
        continue;
      }

      try {
        const transfer = await createAsaasTransfer({
          value:             transferAmount,
          pixAddressKey:     settings.pix_key,
          pixAddressKeyType: mapPixKeyType(settings.pix_key_type),
          description:       `Repasse PsiAI - ${charge.id.slice(0, 8)}`,
        });
        await this.repository.markTransferred(charge.id, transfer.id, transferAmount);
        this.fastify.log.info({ chargeId: charge.id, transferId: transfer.id }, "[repasse] Transferência realizada");
      } catch (err) {
        this.fastify.log.error({ err, chargeId: charge.id }, "[repasse] Falha ao transferir");
        await this.repository.releaseTransferClaim(charge.id);
      }
    }
  }
}
