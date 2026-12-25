import { PeriodControl } from "@agency_hub_core/ui/console/PeriodControl";
import { ScreenSections } from "@/components/layout/ScreenSections";
import { ConfigurationTab } from "@/pages/settings/ConfigurationTab";

import { named } from "@/routes/screens/shared";

const ClientHealthPage = named(() => import("./ClientHealthPage.js"), "ClientHealthPage");
const ConnectivityReportsPanel = named(() => import("./ConnectivityReportsPanel.js"), "ConnectivityReportsPanel");
const DbStatsPage = named(() => import("./DbStatsPage.js"), "DbStatsPage");
const LogPage = named(() => import("./LogPage.js"), "LogPage");
const QueuePage = named(() => import("./QueuePage.js"), "QueuePage");

const SECTIONS = {
  log: () => <LogPage />,
  queue: () => <QueuePage />,
  database: () => <DbStatsPage />,
  // The period of these two is the screen's own (`?period=`), drawn here: the other sections have none.
  extension: () => (
    <div className="space-y-4">
      <div className="screen-part-controls"><PeriodControl /></div>
      <ClientHealthPage />
    </div>
  ),
  connectivity: () => <ConnectivityReportsPanel />,
  config: () => <ConfigurationTab />,
};

/**
 * «Разработчик»: one screen of sections (it was six screens, none opened in 14
 * days). Each old address opens its section (lib/redirects.ts); a run of the
 * collection stays a deep page of its own, `/system/dev/log/:runId`. Without
 * an anchor every section is closed: six equals, none read until opened.
 */
export function DevScreen() {
  return <ScreenSections screenId="system-dev" sections={SECTIONS} closed />;
}
