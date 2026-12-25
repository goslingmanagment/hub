import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useParams, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useScreenShown } from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { FrameCaps, Gate, useFramePort, useHosted, useRereadOnShow, watchFrameSeen } from "@/shared/frame/frame";
import { frameClient, kernel as sessionKernel } from "@/shared/hub";
import { followTopics, quietWhileFolded, startFrameLive, type FrameLive } from "@/shared/frame/live";
import { setFrameTold } from "@/shared/frame/poll";
import { RowsNote } from "@/shared/rows/RowsNote";
import { onChanges, topicsOf } from "@/shared/rows/signals";
import { useRowsTab } from "@/shared/rows/useBuilt";
import { ReportBoard } from "./Board";
import { BoardKernel, useCurrentReport, useReport } from "./data";
import { frameState } from "./model";
import { openedAgain, rereadMissed, rereadOnChange } from "./reread";
import type { PortTransport } from "@/shared/frame/transport";
import type { Host } from "./useBoard";
import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import "./board.css";

/**
 * The «Отчёт» board's addresses (package R, R-board.md §1): `/report/:shiftId` and `/report` in a Workboard tab on the
 * cookie session (inside the sign-in gate, without Workboard's frame: the board is the whole window), and
 * `/frame/report[?shift=<id>]` — the same board in the extension's frame over the site, outside the sign-in gate:
 * it never reads `me`, a cookie or storage for auth; its requests go over the extension's port (shared/frame/transport.ts).
 */

const TITLE = "Отчёт смены";
const NO_CAPS: ReadonlySet<string> = new Set();

function Failed({ error, host, retry }: { error: unknown; host: Host; retry: () => void }) {
  const status = hubErrorStatus(error);
  if (status === 401 && host === "frame") return <Gate><b>ChatGoose не вошёл в Hub</b>Войдите в расширении и откройте отчёт снова.</Gate>;
  if (status === 403 || status === 404) return <Gate><b>Такой смены нет</b>Или она не ваша: отчёт открывает тот, чья смена, и команда, которая её видит.</Gate>;
  return (
    <Gate>
      <b>Hub не ответил</b>
      <span>Отчёт не пришёл. Это не значит, что с ним что-то случилось.</span>
      <button type="button" className="btn btn--sec btn--sm" onClick={retry}>Ещё раз</button>
    </Gate>
  );
}

/** One shift's board, read and drawn. */
function ShiftBoard({ shiftId, host, light, transport, seed, find }: {
  shiftId: number;
  host: Host;
  light: number | null;
  transport: PortTransport | null;
  seed?: ShiftReportResponse;
  /** «Найти продажу» open as it opens (`?find=1`). */
  find?: boolean;
}) {
  const read = useReport(shiftId, seed);
  const report = read.data;
  // The frame without a board: the extension's bar says there is nothing to hand in.
  useEffect(() => {
    if (transport && report && report.board === null) transport.post(frameState(shiftId, null));
  }, [transport, report, shiftId]);
  if (read.isPending) return <Gate waiting>Открываем отчёт…</Gate>;
  // A poll that failed (a deploy's 502 for a few seconds) keeps the board and what is typed on it: it reads again by
  // itself. Only no board at all, or Hub refusing the read (signed out, not this person's shift), takes it away.
  const status = read.isError ? hubErrorStatus(read.error) : null;
  if (!report || status === 401 || status === 403 || status === 404) return <Failed error={read.error} host={host} retry={() => void read.refetch()} />;
  if (report.board === null) {
    return <Gate><b>У этой смены нет доски</b>Отчёт этой смены сдаётся постом в «Отчётность», как раньше.</Gate>;
  }
  return <ReportBoard report={report as ShiftReportResponse & { board: NonNullable<ShiftReportResponse["board"]> }} host={host} transport={transport} light={light} find={find === true} />;
}

/** No shift named: the person's own shift that needs them most (`shift-reports/current`); `opened` — how many times the screen was. */
function CurrentBoard({ host, light, transport, opened = 0 }: { host: Host; light: number | null; transport: PortTransport | null; opened?: number }) {
  const { read, shiftId, seed } = useCurrentReport(opened);
  useEffect(() => {
    if (transport && read.data && shiftId === null) transport.post(frameState(null, null));
  }, [transport, read.data, shiftId]);
  if (read.isPending) return <Gate waiting>Открываем отчёт…</Gate>;
  // As `ShiftBoard`: a read again that failed (a deploy's 502 when the frame opens) keeps the board and what is typed on it.
  const status = read.isError ? hubErrorStatus(read.error) : null;
  if (!read.data || status === 401 || status === 403 || status === 404) return <Failed error={read.error} host={host} retry={() => void read.refetch()} />;
  // In a tab, no shift to report: Workboard's own «Смены → Мои», in its frame, says so (no dark screen without a way out).
  if (shiftId === null && host === "tab") return <Navigate to={{ pathname: "/shifts/mine", search: "?noreport=1" }} replace />;
  if (shiftId === null) return <Gate><b>Смены для отчёта нет</b>Отчёт откроется здесь, когда начнётся смена.</Gate>;
  // Another shift is current (the frame kept loaded overnight): its own board, nothing of the last one's carried over.
  return <ShiftBoard key={shiftId} shiftId={shiftId} host={host} light={light} transport={transport} {...(seed === undefined ? {} : { seed })} />;
}

const numberOf = (value: string | null | undefined) => (value && /^\d{1,15}$/.test(value) ? Number(value) : null);

/** `/report/:shiftId`, `/report`: the board in a tab, on Workboard's session. */
export function ReportScreen() {
  const params = useParams();
  const [search] = useSearchParams();
  const shiftId = numberOf(params.shiftId);
  const light = numberOf(search.get("sale"));
  const find = search.get("find") === "1";
  useEffect(() => {
    document.title = TITLE;
  }, []);
  return (
    <BoardKernel.Provider value={sessionKernel}>
      {params.shiftId !== undefined && shiftId === null
        ? <Gate><b>Такой смены нет</b>В адресе нет номера смены.</Gate>
        : shiftId === null
          ? <CurrentBoard host="tab" light={light} transport={null} />
          : <ShiftBoard key={shiftId} shiftId={shiftId} host="tab" light={light} transport={null} find={find} />}
      <RowsNote floating />
    </BoardKernel.Provider>
  );
}

const NOTHING_KNOWN = () => Promise.resolve(null);

/** `/frame/report[?shift=<id>]`: the board in the extension's frame, its requests over the extension's port (handshake v2). */
export function FrameReportScreen() {
  const [search] = useSearchParams();
  const shiftId = numberOf(search.get("shift"));
  const find = search.get("find") === "1";
  useEffect(() => {
    document.title = TITLE;
  }, []);
  // The extension's port (shared/frame/frame.tsx); the board never touches Workboard's own client.
  const link = useFramePort({ client: false });
  // The board's API client in the frame: no credentials, every request over the port.
  const transport = link.kind === "port" ? link.transport : null;
  const kernel = useMemo(() => (transport ? frameClient(transport.fetch) : null), [transport]);
  // The extension keeps the frame loaded while folded: each open asks what changed and reads the board again (and which
  // shift is current) in one request when something did. A find answered in place posts `show` too. Folded, it asks
  // nothing: neither the channel nor the board's timers. Beside other screens (src/host) the frame says which is shown and
  // stops the timers itself; with Workboard's rows there the board is made of them, and only what is not in them is read.
  const queryClient = useQueryClient();
  const live = useRef<(FrameLive & { shown: () => void }) | null>(null);
  const [opened, setOpened] = useState(0);
  const hosted = useHosted();
  const rows = useRowsTab() !== null;
  const onScreen = useScreenShown();
  const seen = useRef(onScreen);
  useEffect(() => {
    seen.current = onScreen;
    // The channel of the board is no news to the screen shown instead of it.
    if (hosted && !rows && !onScreen) setFrameTold(false);
  }, [hosted, rows, onScreen]);
  useEffect(() => {
    if (kernel === null) return;
    const place = hosted ? { seen: () => seen.current, shown: () => undefined, stop: () => undefined } : quietWhileFolded(watchFrameSeen);
    if (rows) {
      const channel = followTopics({ hear: (told) => onChanges((changes) => told(topicsOf(changes))), seen: place.seen, onChanged: (topics) => rereadOnChange(queryClient, shiftId, topics) });
      live.current = { ...channel, shown: place.shown };
      return () => {
        live.current = null;
        channel.stop();
      };
    }
    const channel = startFrameLive({
      ask: (query) => kernel.shiftReportLive({ query }),
      seen: place.seen,
      onReady: (askedAt) => rereadMissed(queryClient, shiftId, askedAt),
      onChanged: (topics) => rereadOnChange(queryClient, shiftId, topics),
      onActive: setFrameTold,
    });
    live.current = { ...channel, shown: place.shown };
    return () => {
      live.current = null;
      channel.stop();
      place.stop();
    };
  }, [hosted, kernel, queryClient, rows, shiftId]);
  useRereadOnShow(transport, useCallback(
    () => {
      live.current?.shown();
      setOpened((times) => times + 1);
      void openedAgain(queryClient, shiftId, () => live.current?.check() ?? NOTHING_KNOWN());
    },
    [queryClient, shiftId],
  ));
  if (link.kind === "waiting") return <Gate waiting>Открываем отчёт…</Gate>;
  if (link.kind === "version") return <UpdateExtension port={link.port} />;
  if (transport === null || kernel === null) return <Gate><b>Откройте отчёт из ChatGoose</b>Отчёт смены открывается кнопкой «Отчёт» в ChatGoose на Fansly или в ChatSpace.</Gate>;
  return (
    <BoardKernel.Provider value={kernel}>
      <FrameCaps.Provider value={link.kind === "port" ? link.caps : NO_CAPS}>
        {shiftId === null
          ? <CurrentBoard host="frame" light={null} transport={transport} opened={opened} />
          : <ShiftBoard key={shiftId} shiftId={shiftId} host="frame" light={null} transport={transport} find={find} />}
      </FrameCaps.Provider>
    </BoardKernel.Provider>
  );
}

/** The extension speaks another version of the frame's protocol: open the board in a tab instead. */
function UpdateExtension({ port }: { port: MessagePort | null }) {
  const [asked, setAsked] = useState(false);
  return (
    <Gate>
      <b>Обновите ChatGoose</b>
      {port ? (
        <>
          <span>Эта версия расширения не умеет открывать отчёт поверх сайта. Пока его можно открыть во вкладке.</span>
          <button type="button" className="btn btn--sec btn--sm" disabled={asked} onClick={() => {
            port.postMessage({ t: "open-tab" });
            setAsked(true);
          }}>{asked ? "Открываем во вкладке…" : "Открыть во вкладке"}</button>
        </>
      ) : (
        <span>Эта версия расширения не умеет открывать отчёт поверх сайта. Пока откройте его из меню ChatGoose: значок расширения, «Сдать смену».</span>
      )}
    </Gate>
  );
}
