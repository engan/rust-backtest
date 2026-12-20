# Automatic strategy research

On Backtest, use **Find and assess a setup**: choose strategy, symbol, timeframe
and either an exact Dataset or 12/18/24 calendar months. An empty UTC cutoff means
the newest completed candles. Exact Dataset plus a fixed cutoff remain available
for TradingView comparisons. Calendar periods are converted to candle counts;
Optimize shows the available count and actual dates. Very large requests are bounded.

Review the simulation profile once: capital, sizing, gearing, direction, fees,
slippage, margin and loss safeguards. Save it locally in this browser and use
**Load profile** on subsequent visits. Loading retains an explicit historical cutoff;
clear it for fresh research. Profiles exclude signal and exit tuning and are not
Pionex trading configurations. Risk-based exits use the fixed risk-per-trade setting;
other exit families use order size. **Find and assess setup** starts research directly.
Manual Backtest remains available through **Show manual Backtest and all parameters**.

In Optimize you can also use **Find robust setups**.
**Open in Optimize** carries the current Backtest settings and starts this process.
The native research service must be running (`npm run dev`). Its first optimized
Rust build can take a few minutes; subsequent starts reuse that build.

## What one run does

1. Fetch one dataset and reserve its last validation-length period as a final holdout.
2. Choose Quick (5,000), Standard (20,000, the default) or Deep (80,000).
   The budget is divided equally among four exit methods. A fixed seed makes
   smaller searches prefixes of larger ones. Native sampling draws unique
   active parameter combinations, including signal lengths, price sources,
   entry modes, ATR or ADX thresholds and the stops and targets of each method.
   Session and Day have the same UTC anchor on Binance, so Day represents both.
3. Within every training window, discover candidates on the first two thirds.
   Tune up to 20 diverse seeds on that same portion. Freeze each tuned center
   and its neighbors before checking them on two successive equal portions of
   the remaining data. Rank by the median neighbor's worst confirmation score.
   Risk and minimum-trade checks also apply. The full research-period table is
   diagnostic and supplies no candidates to these training selections.
4. Start each validation period flat, with indicators initialized from earlier
   bars. Compare the existing setup on the same dates, costs and execution rules.
   Compound the bar-close equity paths across windows, counting gaps as flat.
   Both combined bar-close drawdown and worst individual intrabar drawdown
   must meet the risk limit. Overlapping manual windows have no combined DD.
   A manually tuned setup is a retrospective benchmark.
5. Read the OOS-qualified methods in diagnostic ranking order. Select the first
   with a complete walk-forward comparison that beats the existing setup on
   **both** compounded OOS P&L and strictly more than half of the matched windows.
   A profitable window counts as a win only if it also beats the existing setup
   there. If no method qualifies as challenger, the run ends before holdout or
   automatic Monte Carlo. Otherwise, lock the method and the parameters calibrated
   on its last pre-holdout training slice. Test that setup and the existing setup
   once on the reserved period, using earlier bars for indicator history. A failed
   holdout ends the replacement case. No runner-up gets a second test on it.
6. If source samples are large enough, run Monte Carlo on walk-forward closed trades
   (primary) and the selected candidate's research-period trades (supplementary).
7. Finally refit the chosen method on the newest training-length slice, including the
   former holdout. This is a separate **next-period setup**, without later validation.
   It never replaces the earlier candidate or its holdout evidence in the report.

The assessment distinguishes keeping the current setup, a tested improvement
within the chosen risk limit, and insufficient evidence. A replacement needs
higher compounded walk-forward P&L, wins against the incumbent in a majority
of matching windows, and a positive holdout ahead of the incumbent with at
least 30 closed trades. Monte Carlo must finish with loss frequency below 50%
and its 95th-percentile drawdown within the selected limit. These are decision
rules for historical evidence. When all four methods have enough trades and
lose the comparison, the assessment retains an existing setup that meets the
same walk-forward evidence checks. The final holdout stays reserved.
The latest refit has its own untested status.
Sampled browser reports retain the ten highest-ranked diagnostic rows, the total
evaluated, the seed, parameter axes and window evidence. Native CLI reports
retain the complete diagnostic ranking. Archived comparisons can still be inspected.

## Inspecting the result

- Research ranking: broad candidates over the research period, excluding holdout.
- Calibrated setup: refined parameters selected on the latest pre-holdout training slice.
- Nearby settings: profitability and eligibility of local neighbors on that same
  training slice. This measures sensitivity, not out-of-sample performance.
- Existing setup comparison: walk-forward totals and final-period results on matching
  dates. A larger historical P&L alone does not establish that replacement is justified.
- **All selected parameters** exposes the complete executable parameter object.
- **Open selected setup in Backtest** transfers parameters, market, exact candle count,
  exclusive cutoff, capital, costs and margin flags, then runs the Backtest.
- When the assessment says **Keep existing setup**, **Open existing setup in Backtest**
  replays the original strategy parameters on the same research dates, including
  its original stop method, costs and exchange increments. The resulting P&L
  covers the full research period. The walk-forward total covers validation windows.
- **Inspect latest setup in Backtest** uses the separate latest calibration period.
  Its return is training performance and must not be presented as future validation.

The search samples a bounded part of the supported parameter space. Small samples,
negative holdout results and unstable neighborhoods should remain visible. Repeating
search design changes after inspecting holdout data also consumes its independence.

Repeat with new closed candles at the selected step interval to assess changing
market conditions. There is no background trading or scheduled recalibration.
Export the comparison to retain the methods, calibration dates, benchmark, holdout,
Monte Carlo references and separate next-period calibration.
Each follow-up in a new comparison records the challenger's research job ID.

## Reopening saved results

Optimize and Monte Carlo ask the local Rust service to check the archived jobs
again on import and reload. Keep the original job folders together. An imported
comparison retains its original contents. **Export original** downloads the
imported data when a separate checked view is available. Historical comparisons
can still be exported, including those created before the current v3 format.

A matching final period, its benchmark, the simulation and the latest calibration
have separate checks. Missing simulation evidence leaves a valid final result
visible, but cannot support a positive replacement decision. If the service or
the original records are unavailable, inspect the historical report or reconnect
and reload. Verification never schedules another holdout or another search.

**View Monte Carlo** in the automatic summary opens the exact stress job for
the selected challenger, even after you inspected a different row. **Run Monte
Carlo** on an individual candidate starts a separate experiment. A new
calibration has no later validation and cannot inherit the tested setup's result.

## Comparing a Backtest with TradingView

After a run, **TradingView comparison** shows the strategy, stop method, market,
actual candle count, first and last candle opens, and exclusive cutoff in UTC.
Match the symbol, interval, strategy settings and history in TradingView.
When the cutoff is blank, the latest candle may still be forming.

Open **Compare TradingView trade CSV** and choose or drop an English **List of
trades** export. Set the export's time zone (default **Europe/Oslo**). The file
is read locally. The comparison starts with the earliest entry and shows the
first differing entry or exit with both sets of values. It checks direction,
timestamp at export precision, signal, fill price, quantity and, when supplied,
closed net P&L to the nearest cent.
