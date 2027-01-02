import { DAILY_COST_LIMIT_USD_MAX, DAILY_COST_LIMIT_USD_MIN, DAILY_TOKEN_LIMIT_MAX, providerReportsCost, type ProviderId } from "@ownbot/contracts";
import { TextField } from "../shared/form";

export function UsageQuotaFields({ provider, tokens, setTokens, cost, setCost }: {
  provider: ProviderId; tokens: string; setTokens(value: string): void; cost: string; setCost(value: string): void;
}) {
  return <>
    <TextField label="Daily token limit" note={`1–${DAILY_TOKEN_LIMIT_MAX.toLocaleString("en-US")} tokens`}
      placeholder="Unlimited" value={tokens} onChangeText={setTokens} keyboardType="number-pad" />
    {providerReportsCost(provider) && <TextField label="Daily cost limit (USD)"
      note={`$${DAILY_COST_LIMIT_USD_MIN}–$${DAILY_COST_LIMIT_USD_MAX.toLocaleString("en-US")}`}
      placeholder="Unlimited" value={cost} onChangeText={setCost} keyboardType="decimal-pad" />}
  </>;
}
