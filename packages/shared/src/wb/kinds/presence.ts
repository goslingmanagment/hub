/** When each fan of the page's «Пульс» was last seen on the platform: fan id → ISO. The key is the page's id; about five minutes behind. */
export type WbPresenceDoc = Record<string, string>;
