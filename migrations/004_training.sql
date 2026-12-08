-- 004: Company Training. Per tenant: the company profile (draft from the analyzer, edited and confirmed by the company)
-- and one row per interview answer. Same row shape as the other tenant tables (see 001).

CREATE TABLE IF NOT EXISTS company_profiles (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS company_profiles_updated ON company_profiles (updated_at);

CREATE TABLE IF NOT EXISTS training_answers (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  question_id text GENERATED ALWAYS AS (data->>'questionId') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS training_answers_updated ON training_answers (updated_at);
CREATE INDEX IF NOT EXISTS training_answers_question ON training_answers (tenant_id, question_id);
