/**
 * Kill-switch dos módulos pausados.
 *
 * Em pausa (dez/2026): cobranças de paciente via Asaas (módulo financeiro) e
 * todo o envio/recebimento de WhatsApp. O código permanece inteiro no repo.
 *
 * Para religar: defina a env var correspondente como "true" no ambiente
 * (Railway / Vercel) — não é preciso alterar código.
 *
 * ATENÇÃO: isto NÃO cobre a assinatura do psicólogo (create-asaas-checkout /
 * página /assinatura do front), que segue ativa de propósito.
 */
export const FINANCIAL_MODULE_ENABLED = process.env.FINANCIAL_MODULE_ENABLED === 'true';

export const WHATSAPP_MODULE_ENABLED = process.env.WHATSAPP_MODULE_ENABLED === 'true';
