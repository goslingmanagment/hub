/**
 * @agency_hub_core/ui — the shared design system of Hub's web apps.
 *
 * Styles: import "@agency_hub_core/ui/styles.css" once (or the relative path from CSS).
 * Money, dates, plurals and words are @agency_hub_core/look's. Helpers without React live in their own modules, importable alone:
 *   @agency_hub_core/ui/period    the period model (week · 14 · 30 · own range) and its address
 *   @agency_hub_core/ui/theme     light / dark / as the system, shared by both apps
 *   @agency_hub_core/ui/hubClient the Hub API client on the cookie session
 *   @agency_hub_core/ui/shiftReview the rules of «Разбор смены» and a shift's three quality numbers
 *   @agency_hub_core/ui/heldSends   a held send and its resolve, in words, for the send's platform
 *   @agency_hub_core/ui/shiftReports shift reports and the posts in «Отчётность» in words, and what of them waits for the owner
 *   @agency_hub_core/ui/sites       the production names of the console and the chatters' site
 *   @agency_hub_core/ui/markdown    markdown into a tree the app draws itself (Markdown), no HTML, no images
 *   @agency_hub_core/ui/screens     the owner's place in one table: every screen of both apps, the sections, the menus
 *   @agency_hub_core/ui/place       which place a session is in, what a link to the other app carries, the menu's number
 *   @agency_hub_core/ui/palette     the search (⌘K) over the screens of both apps
 *   @agency_hub_core/ui/path        an address's path as the router matches it
 * The frame of the owner's place and its search window, both apps': components/Place.tsx,
 * components/Palette.tsx, styles/place.css.
 */
export { Avatar } from "./components/Avatar.js";
export { Badge, StatusBadge, StatusDot, type Tone } from "./components/Badge.js";
export { Bar } from "./components/Bar.js";
export { Button, IconButton, LinkButton } from "./components/Button.js";
export { Card, Section } from "./components/Card.js";
export { Chip } from "./components/Chip.js";
export { cx } from "./components/cx.js";
export { Delta, readDelta, type DeltaProps } from "./components/Delta.js";
export { Disclosure } from "./components/Disclosure.js";
export { Drawer, SidePanel } from "./components/Drawer.js";
export { SaleChainTrigger, type ChainLinkRenderer } from "./components/SaleChain.js";
export { saleReversalBadge } from "./reversals.js";
export { Duration } from "./components/Duration.js";
export { Facts, type FactItem } from "./components/Facts.js";
export { Checkbox, Field, Select, Switch, Textarea, TextInput } from "./components/Field.js";
export { Fan, collidingFanNames, fanNameCollides } from "./components/Fan.js";
export { useGlide } from "./components/glide.js";
export { HeatGrid, type HeatGridRow, type HeatStep } from "./components/HeatGrid.js";
export type { LinkIntent } from "./components/intent.js";
export { Kbd } from "./components/Kbd.js";
export { KeyValue, type KeyValueItem } from "./components/KeyValue.js";
export { Markdown } from "./components/Markdown.js";
export { Menu, type MenuAction, type MenuEntry } from "./components/Menu.js";
export { Confirm, Modal } from "./components/Modal.js";
export { Count, Money } from "./components/Money.js";
export { Notice, type NoticeTone } from "./components/Notice.js";
export { PageLabel, PageLabels } from "./components/PageLabel.js";
export { Pagination } from "./components/Pagination.js";
export { PeriodControl } from "./components/PeriodControl.js";
export { QueryNotice, staleDataText } from "./components/QueryNotice.js";
export { RateBar } from "./components/RateBar.js";
export { Person, type PersonStatus } from "./components/Person.js";
export { RowGlide } from "./components/rowGlide.js";
export { ScreenPeriodControl, usePeriodMissing } from "./components/ScreenPeriodControl.js";
export { SearchInput } from "./components/SearchInput.js";
export { Segmented } from "./components/Segmented.js";
export { Skeleton, SkeletonRows, SkeletonText, Spinner, TableSkeleton } from "./components/Skeleton.js";
export { EmptyState, ErrorState } from "./components/States.js";
export { Mark, Table, type Column, type SortState } from "./components/Table.js";
export { Tabs, type TabButton } from "./components/Tabs.js";
export { useHalfMinute } from "./components/ticker.js";
export { TimeMsk } from "./components/TimeMsk.js";
export { Toaster, toast } from "./components/Toast.js";
export { Hint, Tooltip, type ScreenRect } from "./components/Tooltip.js";
export { useDismiss } from "./components/popover.js";
export { useFocusScope } from "./components/focus.js";
export { useFullWindow } from "./components/fullWindow.js";
export { ScreenRoot, ScreenShown, useScreenRoot, useScreenShown } from "./components/screenRoot.js";
