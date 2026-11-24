-- Phase 15: audit entries are append-only, even for the app's own database role.
-- Allowed: the link changes the database makes itself (an evaluation or user deleted -> NULL),
-- deleting entries together with their organization, and replacing the subject snapshot during
-- an erasure request (the app sets codelens.audit_erasure = 'on' in that transaction).
CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- During ON DELETE CASCADE from "Organization" the org row is already gone.
    IF EXISTS (SELECT 1 FROM "Organization" WHERE id = OLD."orgId") THEN
      RAISE EXCEPTION 'audit entries cannot be deleted' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW."orgId" IS DISTINCT FROM OLD."orgId"
     OR NEW.action IS DISTINCT FROM OLD.action
     OR NEW.target IS DISTINCT FROM OLD.target
     OR NEW.before IS DISTINCT FROM OLD.before
     OR NEW.after IS DISTINCT FROM OLD.after
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR (NEW."evaluationId" IS DISTINCT FROM OLD."evaluationId" AND NEW."evaluationId" IS NOT NULL)
     OR (NEW."actorId" IS DISTINCT FROM OLD."actorId" AND NEW."actorId" IS NOT NULL)
     OR (NEW.subject IS DISTINCT FROM OLD.subject
         AND coalesce(current_setting('codelens.audit_erasure', true), '') <> 'on')
  THEN
    RAISE EXCEPTION 'audit entries cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

CREATE OR REPLACE FUNCTION audit_log_no_truncate() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit entries cannot be truncated' USING ERRCODE = 'insufficient_privilege';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_no_truncate();