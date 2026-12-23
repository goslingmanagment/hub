/**
 * How many custom orders of a page are paid or shot and not given, while no person leads customs: a line of the acting
 * team lead's. The key is the page's id, `0` — orders of no known page. No row — none, or a person leads customs.
 */
export interface WbWaitingOrdersDoc {
  orders: number;
}
