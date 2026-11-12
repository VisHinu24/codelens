-- CreateEnum
CREATE TYPE "VivaKind" AS ENUM ('what', 'why', 'what_if');

-- CreateEnum
CREATE TYPE "VivaSessionStatus" AS ENUM ('created', 'open', 'submitted', 'graded', 'grading_failed', 'cancelled');

-- AlterTable
ALTER TABLE "VivaQuestion" ADD COLUMN     "aiFeedback" TEXT,
ADD COLUMN     "aiGrade" DOUBLE PRECISION,
ADD COLUMN     "aiVerdict" TEXT,
ADD COLUMN     "answeredAt" TIMESTAMP(3),
ADD COLUMN     "code" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "gradedAt" TIMESTAMP(3),
ADD COLUMN     "kind" "VivaKind" NOT NULL DEFAULT 'what',
ADD COLUMN     "overriddenAt" TIMESTAMP(3),
ADD COLUMN     "overriddenById" TEXT,
ADD COLUMN     "overrideGrade" DOUBLE PRECISION,
ADD COLUMN     "overrideNote" TEXT;

-- CreateTable
CREATE TABLE "VivaSession" (
    "id" TEXT NOT NULL,
    "evaluationId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "timeLimitSec" INTEGER NOT NULL,
    "status" "VivaSessionStatus" NOT NULL DEFAULT 'created',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "deadlineAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "gradedAt" TIMESTAMP(3),
    "gradingError" TEXT,

    CONSTRAINT "VivaSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VivaSession_tokenHash_key" ON "VivaSession"("tokenHash");

-- CreateIndex
CREATE INDEX "VivaSession_evaluationId_idx" ON "VivaSession"("evaluationId");

-- CreateIndex
CREATE UNIQUE INDEX "VivaQuestion_evaluationId_position_key" ON "VivaQuestion"("evaluationId", "position");

-- AddForeignKey
ALTER TABLE "VivaQuestion" ADD CONSTRAINT "VivaQuestion_overriddenById_fkey" FOREIGN KEY ("overriddenById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VivaSession" ADD CONSTRAINT "VivaSession_evaluationId_fkey" FOREIGN KEY ("evaluationId") REFERENCES "Evaluation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

