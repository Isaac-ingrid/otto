// Wire examples shared by the Connector producer and Steward consumer tests.
export const quotaSettlements = [
  {errorMessage:"429 retry after 60s", waitMs:60_000},
  {errorMessage:"429 too many requests", waitMs:null},
] as const;

export function quotaSettlement(input: typeof quotaSettlements[number], ts:number) {
  return {
    outcome:"error", errorClass:"rate_limited", errorMessage:input.errorMessage,
    ...(input.waitMs === null ? {} : {limitedUntil:ts+input.waitMs}),
  } as const;
}
