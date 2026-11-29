-- Phase 15: audit entries outlive the evaluation they are about.
ALTER TABLE "AuditLog" DROP CONSTRAINT "AuditLog_evaluationId_fkey";
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_evaluationId_fkey" FOREIGN KEY ("evaluationId") REFERENCES "Evaluation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AuditLog" ADD COLUMN "subject" JSONB;
