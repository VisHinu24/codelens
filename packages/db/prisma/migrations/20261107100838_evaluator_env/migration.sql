-- AlterTable
ALTER TABLE "Evaluation" ADD COLUMN     "rerunOfId" TEXT;

-- AlterTable
ALTER TABLE "Submission" ADD COLUMN     "envKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "envSealed" TEXT;
