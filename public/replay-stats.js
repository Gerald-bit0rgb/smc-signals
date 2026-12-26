export function replayMetrics({ wins, losses, expired }) {
  const resolved = wins + losses;
  return {
    wins,
    losses,
    expired,
    resolved,
    targetRate: resolved ? wins / resolved : null,
  };
}
