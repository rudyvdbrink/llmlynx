-- Secrets users store for agents to fill into web pages without seeing them.

-- CreateTable
CREATE TABLE "UserSecret" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "valueEncrypted" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "UserSecret_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "UserSecret_userId_handle_key" ON "UserSecret"("userId", "handle");

-- The secrets an agent may use
-- AlterTable
ALTER TABLE "Agent" ADD COLUMN "secrets" JSONB;
