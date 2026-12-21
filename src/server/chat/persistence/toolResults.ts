import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { ToolFile, ToolImage } from "@/server/tools/mcp";
import type { FileCard } from "@/lib/files";
import type { ApprovalDecision, PauseOutcome, StepSecurity } from "@/lib/types";
import type { ReadFact, RunRecord } from "@/server/tools/definitions";
import { staleText, staleVersions, type ExpectedVersion, type StaleVersion } from "@/server/files/store";
import type { StepRun } from "../context/view";
import type { StepWriter } from "./steps";

/** Thrown in the transaction that stores a tool step whose files changed since the tool read them. */
class StaleFiles extends Error {
  constructor(readonly stale: StaleVersion[]) {
    super("The files changed since the tool read them.");
  }
}

/** A tool call as stored in Message.toolCalls. */
export type StoredToolCall = {
  id: string; name: string; arguments: Record<string, unknown>;
  subagent?: { runId: string; batch: string };
};

export type ToolResultStep = {
  call: StoredToolCall;
  content: string; // what the model gets back
  label: string; // what the chat view shows
  error: boolean;
  diagnostic?: string;
  images: ToolImage[]; // what the model sees, such as a screenshot
  files: ToolFile[]; // files the tool made or changed: new versions in the chat's sandbox
  deletions?: string[]; // the paths of the files the tool deleted from the sandbox
  repository?: { path: string; git: string }; // a git repository's new .git folder (a gzipped tar, base64)
  shared?: FileCard[]; // files of the sandbox the tool gives the user (share_file)
  approval?: { decision: ApprovalDecision }; // what the user chose before code ran in a tainted chat
  security?: StepSecurity; // what the security checks found in the result, which the model then did not get, unless the user marked it fine
  expect?: ExpectedVersion[]; // the versions its files must still have: else the step is stored as an error, without them
  changeset?: string; // the id of the files an edit_files call changed together
  failedLabel?: (note: string) => string; // the label of the step when its changes could not be stored
  // What the model gets of the text that is stored (`content`, or the error in its place): with the
  // notes of the tool loop. The step stores that, so a later request can send it again as it was
  sent?: (text: string, error: boolean) => string;
  hash?: string; // of the result's own text, to tell a second copy of it (see ../context/reduce.ts)
  sameAs?: string; // the step whose identical result this one refers to
  read?: ReadFact; // read_file: what it showed of which file
  run?: RunRecord; // the run of code or the install behind it: the step keeps its id and how it ended
  replaces?: boolean; // it takes the place of the call's stored result, which was withheld until the user marked it fine
};

/**
 * What saveToolResult stored: the ids of the images, and the cards of the
 * files (deletions left out). `failure` is what the model gets instead of the
 * tool's own text when the step's changes could not be stored, such as files
 * that changed after the tool read them; `note` says why, after the label.
 */
export type SavedToolResult = {
  id?: string; // the stored step; none when it was not stored
  position?: number; // its place in the conversation
  content: string; // what the model gets as the result, as it was stored
  imageIds: string[];
  files: FileCard[];
  failure?: { text: string; note: string };
};

/** Tool calls of a single reply, including replacements after a pause. */
export function createToolStore(
  conversationId: string,
  saveStep: StepWriter,
  clean: (text: string) => string,
  isSaved: () => boolean
) {
  // The stored tool steps of this reply by their call's id, with what they keep for the chat view and
  // the paths of the files stored with them, deleted ones included
  const toolSteps = new Map<string, { id: string; metadata: Prisma.InputJsonObject; paths: Set<string> }>();

  return {
    async saveToolResult({
      call,
      content,
      label,
      error,
      diagnostic,
      images,
      files,
      deletions,
      repository,
      shared,
      approval,
      security,
      expect,
      changeset,
      failedLabel,
      sent,
      hash,
      sameAs,
      read,
      run,
      replaces,
    }: ToolResultStep): Promise<SavedToolResult> {
      const earlier = replaces ? toolSteps.get(call.id) : undefined;
      // What the call did to the sandbox was stored with the result that was withheld
      if (earlier?.paths.size) {
        files = files.filter((f) => !earlier.paths.has(f.name));
        deletions = deletions?.filter((name) => !earlier.paths.has(name));
        expect = undefined;
      }
      // What the model gets is what is stored
      const text = clean(sent ? sent(content, error) : content);
      label = clean(label);
      const ran: StepRun | null = run?.id ? { id: run.id, kind: run.kind, status: run.status } : null;
      const none: SavedToolResult = { imageIds: [], files: [], content: text };
      if (isSaved()) return none;
      const attachments: Prisma.MessageAttachmentCreateWithoutMessageInput[] = [
        ...images.map((i) => ({ mimeType: i.mimeType, data: Buffer.from(i.data, "base64") })),
        ...files.map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          data: Buffer.from(f.data, "base64"),
          ...(f.origin ? { origin: f.origin } : {}),
          ...(f.text !== undefined ? { text: f.text } : {}),
          ...(f.info ? { info: f.info as Prisma.InputJsonObject } : {}),
          ...(f.restoredFrom ? { restoredFrom: f.restoredFrom } : {}),
          ...(f.scans ? { scans: f.scans } : {}),
        })),
        // A deletion holds no data: it marks where the file's history ends
        ...(deletions ?? []).map((name) => ({
          name,
          mimeType: "application/octet-stream",
          data: Buffer.alloc(0),
          deleted: true,
          origin: "code",
        })),
      ].map((a) => ({ ...a, size: (a.data as Buffer).length }));
      const metadata: Prisma.InputJsonObject = {
        label,
        error,
        ...(diagnostic ? { failure: clean(diagnostic) } : {}),
        ...(security ? { security } : {}),
        ...(shared?.length ? { shared: shared.map((f) => f.id) } : {}),
        ...(approval ? { approval } : {}),
        ...(changeset ? { changeset } : {}),
        ...(hash ? { hash } : {}),
        ...(sameAs ? { sameAs } : {}),
        ...(read ? { read } : {}),
        ...(ran ? { run: ran } : {}),
      };
      // The files must still be as the tool read them: checked in the transaction that stores the new versions
      const checkVersions = expect?.length
        ? async (tx: Prisma.TransactionClient) => {
            const stale = await staleVersions(tx, conversationId, expect);
            if (stale.length) throw new StaleFiles(stale);
          }
        : undefined;
      try {
        // A repository's .git folder changes together with its files
        const saveRepository = repository
          ? (tx: Prisma.TransactionClient) => {
              const git = Buffer.from(repository.git, "base64");
              return tx.sandboxRepo.upsert({
                where: { conversationId_path: { conversationId, path: repository.path } },
                create: { conversationId, path: repository.path, git, size: git.length },
                update: { git, size: git.length },
              });
            }
          : undefined;
        const { id, position, attachments: stored } = await saveStep(
          {
            role: "tool",
            content: text,
            toolCallId: call.id,
            toolName: call.name,
            metadata,
            attachments: attachments.length ? { create: attachments } : undefined,
          },
          saveRepository,
          checkVersions,
          earlier?.id
        );
        toolSteps.set(call.id, { id, metadata, paths: new Set(stored.flatMap((a) => a.name ?? [])) });
        return {
          id,
          position,
          content: text,
          imageIds: stored.filter((a) => a.name === null).map((a) => a.id),
          files: stored
            .filter((a) => a.name !== null && !a.deleted)
            .map((a) => ({ id: a.id, name: a.name!, mimeType: a.mimeType, size: a.size ?? 0 })),
        };
      } catch (err) {
        const changes = files.length > 0 || !!deletions?.length || !!repository;
        if (!(err instanceof StaleFiles)) console.error(`Storing the result of ${call.name} failed: ${(err as Error)?.message || err}`);
        if (!changes) return none;
        // The model must not take changes that were not stored for done
        const failure =
          err instanceof StaleFiles
            ? { text: staleText(err.stale), note: "files changed meanwhile" }
            : { text: "Error: the result could not be stored, so the sandbox did not change. Try again.", note: "not stored" };
        // The step is stored as the error it became, without its files
        failure.text = clean(sent ? sent(failure.text, true) : failure.text);
        let stored: { id?: string; position?: number } = {};
        try {
          const { hash: _hash, sameAs: _sameAs, read: _read, ...kept } = metadata;
          const errorMeta: Prisma.InputJsonObject = { ...kept, label: clean(failedLabel?.(failure.note) ?? label), error: true };
          const { id, position, attachments: files } = await saveStep(
            { role: "tool", content: failure.text, toolCallId: call.id, toolName: call.name, metadata: errorMeta },
            undefined,
            undefined,
            earlier?.id
          );
          toolSteps.set(call.id, { id, metadata: errorMeta, paths: new Set(files.flatMap((a) => a.name ?? [])) });
          stored = { id, position };
        } catch {
          // As with persist(): the reply goes on even if a step cannot be stored.
        }
        return { ...none, ...stored, content: failure.text, failure };
      }
    },
    async saveSandboxRun(callId: string, run: RunRecord, replaces = false) {
      try {
        const stored = replaces
          ? await prisma.sandboxRun.findFirst({
              where: { conversationId, toolCallId: callId, status: "withheld" },
              orderBy: { createdAt: "desc" },
              select: { id: true },
            })
          : null;
        if (stored) {
          await prisma.sandboxRun.update({ where: { id: stored.id }, data: { status: run.status } });
          return;
        }
        await prisma.sandboxRun.create({
          data: {
            conversationId,
            toolCallId: callId,
            kind: run.kind,
            language: run.language,
            code: run.code,
            output: run.output,
            status: run.status,
            durationMs: run.durationMs,
            ...(run.id ? { id: run.id } : {}),
            ...(run.printedBytes !== undefined ? { printedBytes: run.printedBytes } : {}),
            ...(run.files ? { files: run.files } : {}),
          },
        });
      } catch (err) {
        console.error(`Storing a run failed: ${(err as Error)?.message || err}`);
      }
    },
    async saveToolDecision(callId: string, decision: PauseOutcome) {
      const step = toolSteps.get(callId);
      const security = step?.metadata.security;
      if (!step || !security) return;
      try {
        // Also after the reply was stopped: the choice then was "stop"
        await prisma.message.update({
          where: { id: step.id },
          data: { metadata: { ...step.metadata, security: { ...(security as Prisma.InputJsonObject), decision } } },
        });
      } catch {
        // As with persist(): the reply goes on even if this cannot be stored.
      }
    },
  };
}
