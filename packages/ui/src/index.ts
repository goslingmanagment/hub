/**
 * @agency_hub_core/ui — the shared design system of Hub's web apps.
 *
 * Styles: import "@agency_hub_core/ui/styles.css" once (or the relative path from CSS).
 * Money, dates, plurals and words are @agency_hub_core/look's. Helpers without React live in their own modules, importable alone:
 *   @agency_hub_core/ui/ribbon    the shift ribbon's clock: where its rows start, which row an instant is in
 *   @agency_hub_core/ui/period    the period model (week · 14 · 30 · own range) and its address
 *   @agency_hub_core/ui/theme     light / dark / as the system, shared by both apps
 *   @agency_hub_core/ui/hubClient the Hub API client on the cookie session
 *   @agency_hub_core/ui/shiftReview the rules of «Разбор смены» and a shift's three quality numbers
 *   @agency_hub_core/ui/teamAccess  people's access: states, the join link, words of links and devices
 *   @agency_hub_core/ui/heldSends   a held send and its resolve, in words, for the send's platform
 *   @agency_hub_core/ui/shiftReports shift reports and the posts in «Отчётность» in words, and what of them waits for the owner
 *   @agency_hub_core/ui/sites       the production names of the console and the chatters' site
 *   @agency_hub_core/ui/markdown    markdown into a tree the app draws itself (Markdown), no HTML, no images
 *   @agency_hub_core/ui/screens     the owner's place in one table: every screen of both apps, the sections, the menus
 *   @agency_hub_core/ui/place       which place a session is in, what a link to the other app carries, the menu's number
 *   @agency_hub_core/ui/palette     the search (⌘K) over the screens of both apps
 *   @agency_hub_core/ui/path        an address's path as the router matches it
 * The frame of the owner's place and its search window, both apps': components/Place.tsx,
 * components/Palette.tsx, styles/place.css (the console imports that file and the tokens and components).
 */
export { Avatar, type AvatarProps } from "./components/Avatar.js";
export { Badge, StatusBadge, StatusDot, type Tone } from "./components/Badge.js";
export { Bar } from "./components/Bar.js";
export { Button, IconButton, LinkButton, type ButtonProps, type ButtonSize, type ButtonVariant, type IconButtonProps, type IconComponent, type LinkButtonProps } from "./components/Button.js";
export { Card, Section, type CardProps, type SectionProps } from "./components/Card.js";
export { Chip, type ChipProps } from "./components/Chip.js";
export { cx } from "./components/cx.js";
export { DELTA_SMALL_BASE_COUNT, DELTA_SMALL_BASE_MILLS, Delta, deltaText, readDelta, type DeltaProps, type DeltaReading, type DeltaRule } from "./components/Delta.js";
export { Disclosure } from "./components/Disclosure.js";
export { Drawer, SidePanel, type DrawerProps, type PanelSize, type SidePanelProps } from "./components/Drawer.js";
export { SaleChain, SaleChainTrigger, type ChainLinkRenderer } from "./components/SaleChain.js";
export { saleReversalBadge, type SaleReversalBadge } from "./reversals.js";
export { Duration } from "./components/Duration.js";
export { Facts, type FactItem } from "./components/Facts.js";
export { Checkbox, Field, Select, Switch, Textarea, TextInput } from "./components/Field.js";
export { Fan, collidingFanNames, fanFallback, fanNameCollides, type FanLike, type FanProps } from "./components/Fan.js";
export { useGlide } from "./components/glide.js";
export { HeatGrid, type HeatGridProps, type HeatGridRow, type HeatStep } from "./components/HeatGrid.js";
export { Kbd } from "./components/Kbd.js";
export { KeyValue, type KeyValueItem } from "./components/KeyValue.js";
export { Markdown } from "./components/Markdown.js";
export { Menu, type MenuAction, type MenuEntry, type MenuProps, type TriggerProps } from "./components/Menu.js";
export { Confirm, Modal, type ConfirmFact, type ConfirmProps, type ModalProps } from "./components/Modal.js";
export { Count, Money, type MoneyProps } from "./components/Money.js";
export { Notice, type NoticeTone } from "./components/Notice.js";
export { PageLabel, PageLabels, type PageLabelProps } from "./components/PageLabel.js";
export { Pagination } from "./components/Pagination.js";
export { PeriodControl } from "./components/PeriodControl.js";
export { QueryNotice, staleDataText } from "./components/QueryNotice.js";
export { RateBar, type RateBarProps } from "./components/RateBar.js";
export { Person, type PersonStatus } from "./components/Person.js";
export { RowGlide } from "./components/rowGlide.js";
export { ScreenPeriodControl, usePeriodMissing } from "./components/ScreenPeriodControl.js";
export { SearchInput, type SearchInputProps } from "./components/SearchInput.js";
export { Segmented, type SegmentedOption } from "./components/Segmented.js";
export { Skeleton, SkeletonRows, SkeletonText, Spinner, TableSkeleton } from "./components/Skeleton.js";
export { EmptyState, ErrorState } from "./components/States.js";
export { Mark, Table, type Column, type MarkProps, type SortDirection, type SortState, type TableProps } from "./components/Table.js";
export { Tabs, type TabButton, type TabItem } from "./components/Tabs.js";
export { TimeMsk, type TimeShow } from "./components/TimeMsk.js";
export { Toaster, toast } from "./components/Toast.js";
export { Hint, Tooltip, type ScreenRect, type TooltipProps } from "./components/Tooltip.js";
export { rectAnchor, useAnchoredPosition, useDismiss, type AnchorLike } from "./components/popover.js";
export { useFocusScope, type InitialFocus } from "./components/focus.js";
export { useFullWindow } from "./components/fullWindow.js";
export { isFolded, ScreenRoot, ScreenShown, useScreenRoot, useScreenShown } from "./components/screenRoot.js";
