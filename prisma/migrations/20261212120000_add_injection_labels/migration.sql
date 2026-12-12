-- Flagged text the user marked fine, kept to fine-tune the prompt injection guard on.

-- CreateTable
CREATE TABLE "InjectionLabel" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "score" REAL,
    "tool" TEXT,
    "source" TEXT,
    "stepId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InjectionLabel_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "InjectionLabel_userId_createdAt_idx" ON "InjectionLabel"("userId", "createdAt");
