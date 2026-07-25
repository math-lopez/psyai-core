ALTER TABLE financial_charges
  ADD COLUMN IF NOT EXISTS transfer_claimed_at timestamptz;
