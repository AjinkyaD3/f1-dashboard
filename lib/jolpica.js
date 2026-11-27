// Jolpica (the Ergast successor): free standings, calendar and results since 1950.
const BASE = process.env.JOLPICA_BASE || 'https://api.jolpi.ca/ergast/f1/';
const cache = new Map();
const TTL = 10 * 60 * 1000; // stays well under Jolpica's 500 requests/hour

async function cached(path) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const r = await fetch(BASE + path, { headers: { 'User-Agent': 'f1-dashboard/1.0' } });
  if (!r.ok) throw new Error(`Jolpica HTTP ${r.status}`);
  const data = await r.json();
  cache.set(path, { at: Date.now(), data });
  return data;
}

export async function standings(season = 'current') {
  const [d, c, cal, last] = await Promise.allSettled([
    cached(`${season}/driverStandings.json`),
    cached(`${season}/constructorStandings.json`),
    cached(`${season}.json`),
    cached(`${season}/last/results.json`),
  ]);
  const val = (r) => (r.status === 'fulfilled' ? r.value?.MRData : null);
  const ds = val(d)?.StandingsTable?.StandingsLists?.[0]?.DriverStandings || [];
  const cs = val(c)?.StandingsTable?.StandingsLists?.[0]?.ConstructorStandings || [];
  const races = val(cal)?.RaceTable?.Races || [];
  const lr = val(last)?.RaceTable?.Races?.[0];
  return {
    season: val(cal)?.RaceTable?.season || season,
    drivers: ds.map((s) => ({
      pos: s.position, points: s.points, wins: s.wins,
      name: `${s.Driver.givenName} ${s.Driver.familyName}`, code: s.Driver.code,
      team: s.Constructors?.[0]?.name || '',
    })),
    constructors: cs.map((s) => ({ pos: s.position, points: s.points, wins: s.wins, name: s.Constructor.name })),
    calendar: races.map((r) => ({
      round: r.round, name: r.raceName, circuit: r.Circuit?.circuitName,
      country: r.Circuit?.Location?.country, date: r.date, time: r.time,
    })),
    lastRace: lr ? {
      name: lr.raceName,
      results: (lr.Results || []).map((x) => ({
        pos: x.position, name: `${x.Driver.givenName} ${x.Driver.familyName}`,
        team: x.Constructor?.name, status: x.status, points: x.points, time: x.Time?.time || '',
      })),
    } : null,
    errors: [d, c, cal, last].filter((r) => r.status === 'rejected').map((r) => r.reason.message),
  };
}

// Raw race list for the season (includes FP/Qualifying/Sprint session times).
export async function calendar(season = 'current') {
  return (await cached(`${season}.json`))?.MRData?.RaceTable?.Races || [];
}
