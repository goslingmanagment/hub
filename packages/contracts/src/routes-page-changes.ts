// Page management's two doors (docs/plans/2026-12-10-page-management), one service behind both: the owner's console
// (owner session) and agent keys of the page (`write:page_changes` prepares, discards, reads; `approve:page_changes`
// approves — its own drafts too, as the owner's button — resolves and undoes). The page's own switch and the global
// one are the owner's alone, as are the dictionary of forbidden words and the keys' grants.

import { z } from "zod";

import {
  pageChangeApproveBodySchema,
  pageChangeDiscardBodySchema,
  pageChangePrepareBodySchema,
  pageChangeResolveBodySchema,
  pageChangeSetListSchema,
  pageChangeSetWireSchema,
  pageChangeUndoBodySchema,
  pageManageStateSchema,
  pageManageSwitchBodySchema,
} from "./page-changes.ts";
import { errorResponseSchema } from "./primitives.ts";

const pageParams = z.object({ pageLabel: z.string().min(1).max(100) });
const pageSetParams = pageParams.extend({ id: z.coerce.number().int().positive() });
const listQuery = z.object({ status: z.enum(["open", "all"]).default("open"), limit: z.coerce.number().int().min(1).max(100).default(20) });

const errors = { 400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema };
const writes = { ...errors, 409: errorResponseSchema, 422: errorResponseSchema };

export const pageChangeRouteSchemas = {
  // ── the owner's console ────────────────────────────────────────────────────
  adminPageManageState: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "A page's face as Hub last read it, its management switches and its open changes",
    params: pageParams,
    response: { 200: pageManageStateSchema, ...errors },
  },
  adminPageManageSwitch: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Turn a page's management on or off; clear its management stop",
    params: pageParams,
    body: pageManageSwitchBodySchema,
    response: { 200: pageManageStateSchema, ...writes },
  },
  adminPageChangeList: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "A page's change sets, newest first",
    params: pageParams,
    querystring: listQuery,
    response: { 200: pageChangeSetListSchema, ...errors },
  },
  adminPageChangePrepare: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Prepare a change of a page's face: compiled against Hub's last reads, checked, nothing sent",
    params: pageParams,
    body: pageChangePrepareBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  adminPageChangeShow: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "One change set with its diff, steps and actions",
    params: pageSetParams,
    response: { 200: pageChangeSetWireSchema, ...errors },
  },
  adminPageChangeApprove: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Approve a change set as shown (its sha256); the page's actor carries it out step by step",
    params: pageSetParams,
    body: pageChangeApproveBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  adminPageChangeDiscard: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Discard a change set not yet written (a step on its way finishes; the rest is not sent)",
    params: pageSetParams,
    body: pageChangeDiscardBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  adminPageChangeResolve: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Resolve an unknown change by what the page shows: it went, or it did not",
    params: pageSetParams,
    body: pageChangeResolveBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  adminPageChangeUndo: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Prepare the undo of an applied set: a new draft set back to what was before",
    params: pageSetParams,
    body: pageChangeUndoBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  // ── agent keys of the page ─────────────────────────────────────────────────
  agentPageManageState: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "A granted page's face as Hub last read it and its open changes (needs write:page_changes)",
    params: pageParams,
    response: { 200: pageManageStateSchema, ...errors },
  },
  agentPageChangeList: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "A granted page's change sets (needs write:page_changes)",
    params: pageParams,
    querystring: listQuery,
    response: { 200: pageChangeSetListSchema, ...errors },
  },
  agentPageChangePrepare: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Prepare a change of a granted page's face (needs write:page_changes; the page's management on)",
    params: pageParams,
    body: pageChangePrepareBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  agentPageChangeShow: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "One change set of a granted page (needs write:page_changes)",
    params: pageSetParams,
    response: { 200: pageChangeSetWireSchema, ...errors },
  },
  agentPageChangeApprove: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Approve a change set as shown, on the owner's word in the chat for what fans read (needs approve:page_changes)",
    params: pageSetParams,
    body: pageChangeApproveBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  agentPageChangeDiscard: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Discard a change set not yet written (needs write:page_changes)",
    params: pageSetParams,
    body: pageChangeDiscardBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  agentPageChangeResolve: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Resolve an unknown change by what the page shows (needs approve:page_changes)",
    params: pageSetParams,
    body: pageChangeResolveBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
  agentPageChangeUndo: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Prepare the undo of an applied set (needs approve:page_changes)",
    params: pageSetParams,
    body: pageChangeUndoBodySchema,
    response: { 200: pageChangeSetWireSchema, ...writes },
  },
} as const;
