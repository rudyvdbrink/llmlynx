-- CreateTable
CREATE TABLE "AttachmentVariant" (
    "attachmentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "data" BLOB NOT NULL,

    PRIMARY KEY ("attachmentId", "kind"),
    CONSTRAINT "AttachmentVariant_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "MessageAttachment" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

