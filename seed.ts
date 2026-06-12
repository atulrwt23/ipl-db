import pg from 'pg';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Client } = pg;

const DSN = process.env.IPL_DSN ?? 'postgresql://ipl:ipl@localhost:55434/ipl';
const DATA_DIR =
  process.env.DATA_DIR ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');

// ── types ────────────────────────────────────────────────────────────────────

interface MatchJson {
  meta: { data_version: string };
  info: {
    balls_per_over: number;
    city?: string;
    dates: string[];
    event: { match_number?: number; name: string };
    overs?: number;
    outcome: {
      winner?: string;
      by?: { runs?: number; wickets?: number };
      result?: string;
      eliminator?: string;
      method?: string;
    };
    officials?: {
      match_referees?: string[];
      reserve_umpires?: string[];
      tv_umpires?: string[];
      umpires?: string[];
    };
    player_of_match?: string[];
    players: Record<string, string[]>;
    registry?: { people: Record<string, string> };
    season: string | number;
    teams: [string, string];
    toss: { decision: string; winner: string };
    venue?: string;
  };
  innings: Array<{
    team: string;
    super_over?: boolean;
    target?: { runs: number; overs: number };
    overs: Array<{
      over: number;
      deliveries: Array<{
        batter: string;
        bowler: string;
        non_striker: string;
        runs: { batter: number; extras: number; total: number };
        extras?: {
          wides?: number;
          noballs?: number;
          byes?: number;
          legbyes?: number;
          penalty?: number;
        };
        wickets?: Array<{
          player_out: string;
          kind: string;
          fielders?: Array<{ name: string }>;
        }>;
      }>;
    }>;
  }>;
}

interface WicketRow {
  deliveryId: bigint;
  playerOutKey: string | null;
  playerOutName: string;
  kind: string;
  fielders: string[];
}

// ── helpers ──────────────────────────────────────────────────────────────────

function extraType(
  extras: MatchJson['innings'][0]['overs'][0]['deliveries'][0]['extras'],
): string | null {
  if (!extras) return null;
  if (extras.wides)   return 'wide';
  if (extras.noballs) return 'noball';
  if (extras.byes)    return 'bye';
  if (extras.legbyes) return 'legbye';
  if (extras.penalty) return 'penalty';
  return null;
}

function extraRuns(
  extras: MatchJson['innings'][0]['overs'][0]['deliveries'][0]['extras'],
): { wide: number; noball: number; bye: number; legbye: number; penalty: number } {
  if (!extras) return { wide: 0, noball: 0, bye: 0, legbye: 0, penalty: 0 };
  return {
    wide:    extras.wides   ?? 0,
    noball:  extras.noballs ?? 0,
    bye:     extras.byes    ?? 0,
    legbye:  extras.legbyes ?? 0,
    penalty: extras.penalty ?? 0,
  };
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const client = new Client({ connectionString: DSN });
  await client.connect();
  console.log(`Connected to ${DSN}`);

  const files = fs
    .readdirSync(DATA_DIR)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => path.join(DATA_DIR, f));

  console.log(`Found ${files.length} match files in ${DATA_DIR}`);

  // ── phase 1: scan all files for unique entities ──────────────────────────

  const teamsSet   = new Set<string>();
  const venuesMap  = new Map<string, string | null>(); // name → city
  const seasonsSet = new Set<string>();
  const playersMap = new Map<string, string>();         // key → name

  console.log('Scanning files …');
  const allMatches: { matchId: number; data: MatchJson }[] = [];

  for (const filePath of files) {
    const data: MatchJson = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const matchId = parseInt(path.basename(filePath, '.json'), 10);
    allMatches.push({ matchId, data });

    seasonsSet.add(String(data.info.season));
    data.info.teams.forEach(t => teamsSet.add(t));
    if (data.info.venue) venuesMap.set(data.info.venue, data.info.city ?? null);

    if (data.info.registry?.people) {
      for (const [name, key] of Object.entries(data.info.registry.people)) {
        playersMap.set(key, name);
      }
    }
  }

  console.log(
    `  ${seasonsSet.size} seasons, ${teamsSet.size} teams, ` +
    `${venuesMap.size} venues, ${playersMap.size} players`,
  );

  // ── phase 2: insert reference tables ────────────────────────────────────

  for (const season of seasonsSet) {
    await client.query(
      'INSERT INTO seasons(season) VALUES($1) ON CONFLICT DO NOTHING',
      [season],
    );
  }

  for (const name of teamsSet) {
    await client.query(
      'INSERT INTO teams(name) VALUES($1) ON CONFLICT DO NOTHING',
      [name],
    );
  }
  const { rows: teamRows } = await client.query<{ team_id: number; name: string }>(
    'SELECT team_id, name FROM teams',
  );
  const teamId = new Map(teamRows.map(r => [r.name, r.team_id]));

  for (const [name, city] of venuesMap) {
    await client.query(
      'INSERT INTO venues(name, city) VALUES($1, $2) ON CONFLICT(name) DO NOTHING',
      [name, city],
    );
  }
  const { rows: venueRows } = await client.query<{ venue_id: number; name: string }>(
    'SELECT venue_id, name FROM venues',
  );
  const venueId = new Map(venueRows.map(r => [r.name, r.venue_id]));

  if (playersMap.size > 0) {
    const keys  = [...playersMap.keys()];
    const names = [...playersMap.values()];
    await client.query(
      `INSERT INTO players(player_key, name)
       SELECT unnest($1::varchar[]), unnest($2::text[])
       ON CONFLICT(player_key) DO UPDATE SET name = EXCLUDED.name`,
      [keys, names],
    );
  }

  console.log('Reference tables populated. Loading matches …');

  // ── phase 3: process each match ──────────────────────────────────────────

  let done = 0;

  for (const { matchId, data } of allMatches) {
    const info = data.info;

    // Build name → key lookup from this match's registry
    const nameToKey = new Map<string, string>();
    if (info.registry?.people) {
      for (const [name, key] of Object.entries(info.registry.people)) {
        nameToKey.set(name, key);
      }
    }

    const season    = String(info.season);
    const matchDate = info.dates[0];
    const vid       = info.venue ? venueId.get(info.venue) ?? null : null;
    const team1Id   = teamId.get(info.teams[0])!;
    const team2Id   = teamId.get(info.teams[1])!;
    const tossWId   = teamId.get(info.toss.winner) ?? null;

    // Outcome
    const outcome    = info.outcome;
    let outcomeType  = 'no result';
    let winnerId: number | null  = null;
    let winByRuns: number | null = null;
    let winByWkts: number | null = null;
    let winMethod: string | null = null;
    let eliminatorId: number | null = null;

    if (outcome.winner) {
      outcomeType = 'winner';
      winnerId    = teamId.get(outcome.winner) ?? null;
      winByRuns   = outcome.by?.runs    ?? null;
      winByWkts   = outcome.by?.wickets ?? null;
      winMethod   = outcome.method      ?? null;
    } else if (outcome.result === 'tie') {
      outcomeType  = 'tie';
      eliminatorId = outcome.eliminator ? (teamId.get(outcome.eliminator) ?? null) : null;
    }

    await client.query('BEGIN');
    try {
      // Insert match
      await client.query(
        `INSERT INTO matches(
           match_id, season, match_date, venue_id,
           team1_id, team2_id, toss_winner_id, toss_decision,
           outcome_type, winner_id, win_by_runs, win_by_wickets,
           win_method, eliminator_id, player_of_match, match_number,
           event_name, overs
         ) VALUES(
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
         ) ON CONFLICT(match_id) DO NOTHING`,
        [
          matchId, season, matchDate, vid,
          team1Id, team2Id, tossWId, info.toss.decision,
          outcomeType, winnerId, winByRuns, winByWkts,
          winMethod, eliminatorId, info.player_of_match ?? [], info.event?.match_number ?? null,
          info.event?.name ?? 'Indian Premier League', info.overs ?? 20,
        ],
      );

      // Officials
      if (info.officials) {
        const roleMap: Record<string, string> = {
          umpires:          'umpire',
          tv_umpires:       'tv umpire',
          reserve_umpires:  'reserve umpire',
          match_referees:   'match referee',
        };
        for (const [key, role] of Object.entries(roleMap)) {
          for (const name of (info.officials as Record<string, string[]>)[key] ?? []) {
            await client.query(
              `INSERT INTO match_officials(match_id, role, name)
               VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
              [matchId, role, name],
            );
          }
        }
      }

      // Squad
      for (const [teamName, players] of Object.entries(info.players)) {
        const tid = teamId.get(teamName);
        if (!tid) continue;
        for (const playerName of players) {
          await client.query(
            `INSERT INTO match_players(match_id, team_id, player_key, player_name)
             VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
            [matchId, tid, nameToKey.get(playerName) ?? null, playerName],
          );
        }
      }

      // Innings
      let inningsNumber = 0;
      for (const inn of data.innings) {
        inningsNumber++;
        const tid = teamId.get(inn.team);
        if (!tid) continue;

        // Tally extras and totals while iterating deliveries
        const ex = { total: 0, wide: 0, noball: 0, bye: 0, legbye: 0, penalty: 0 };
        let totalRuns    = 0;
        let totalWickets = 0;
        let legalBalls   = 0;

        // Arrays for bulk delivery insert
        const d_inningsId:      number[]          = [];
        const d_overNum:        number[]           = [];
        const d_ballNum:        number[]           = [];
        const d_batterKey:      (string | null)[]  = [];
        const d_batterName:     string[]           = [];
        const d_bowlerKey:      (string | null)[]  = [];
        const d_bowlerName:     string[]           = [];
        const d_nsKey:          (string | null)[]  = [];
        const d_nsName:         string[]           = [];
        const d_runsBatter:     number[]           = [];
        const d_runsExtras:     number[]           = [];
        const d_runsTotal:      number[]           = [];
        const d_extraType:      (string | null)[]  = [];
        const d_isWicket:       boolean[]          = [];

        // Wickets collected after we know delivery IDs
        interface PendingWicket {
          ballIndex: number;
          playerOutKey: string | null;
          playerOutName: string;
          kind: string;
          fielders: string[];
        }
        const pendingWickets: PendingWicket[] = [];

        for (const over of inn.overs) {
          let ballInOver = 0;
          for (const ball of over.deliveries) {
            ballInOver++;
            const et = extraType(ball.extras);
            const er = extraRuns(ball.extras);

            ex.total   += er.wide + er.noball + er.bye + er.legbye + er.penalty;
            ex.wide    += er.wide;
            ex.noball  += er.noball;
            ex.bye     += er.bye;
            ex.legbye  += er.legbye;
            ex.penalty += er.penalty;
            totalRuns  += ball.runs.total;
            if (et !== 'wide' && et !== 'noball') legalBalls++;

            const wickets = ball.wickets ?? [];
            totalWickets += wickets.length;
            const ballIndex = d_inningsId.length;

            d_inningsId.push(0); // placeholder; filled after innings insert
            d_overNum.push(over.over);
            d_ballNum.push(ballInOver);
            d_batterKey.push(nameToKey.get(ball.batter) ?? null);
            d_batterName.push(ball.batter);
            d_bowlerKey.push(nameToKey.get(ball.bowler) ?? null);
            d_bowlerName.push(ball.bowler);
            d_nsKey.push(nameToKey.get(ball.non_striker) ?? null);
            d_nsName.push(ball.non_striker);
            d_runsBatter.push(ball.runs.batter);
            d_runsExtras.push(ball.runs.extras);
            d_runsTotal.push(ball.runs.total);
            d_extraType.push(et);
            d_isWicket.push(wickets.length > 0);

            for (const w of wickets) {
              pendingWickets.push({
                ballIndex,
                playerOutKey:  nameToKey.get(w.player_out) ?? null,
                playerOutName: w.player_out,
                kind:          w.kind,
                fielders:      (w.fielders ?? []).map(f => f.name),
              });
            }
          }
        }

        // Insert innings
        const { rows: inningsRows } = await client.query<{ innings_id: number }>(
          `INSERT INTO innings(
             match_id, innings_number, team_id, super_over,
             target_runs, target_overs, total_runs, total_wickets,
             legal_balls, extras, extras_wide, extras_no_ball,
             extras_bye, extras_leg_bye, extras_penalty
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT(match_id, innings_number) DO NOTHING
           RETURNING innings_id`,
          [
            matchId, inningsNumber, tid, inn.super_over ?? false,
            inn.target?.runs ?? null, inn.target?.overs ?? null,
            totalRuns, totalWickets, legalBalls,
            ex.total, ex.wide, ex.noball, ex.bye, ex.legbye, ex.penalty,
          ],
        );

        if (inningsRows.length === 0) continue; // already seeded
        const inningsId = inningsRows[0].innings_id;

        // Fill in innings ID placeholders and insert deliveries in batch
        d_inningsId.fill(inningsId);

        if (d_inningsId.length === 0) continue;

        const { rows: delRows } = await client.query<{ delivery_id: string }>(
          `INSERT INTO deliveries(
             innings_id, over_number, ball_number,
             batter_key, batter_name, bowler_key, bowler_name,
             non_striker_key, non_striker_name,
             runs_batter, runs_extras, runs_total, extra_type, is_wicket
           )
           SELECT
             unnest($1::int[]),    unnest($2::smallint[]), unnest($3::smallint[]),
             unnest($4::varchar[]), unnest($5::text[]),
             unnest($6::varchar[]), unnest($7::text[]),
             unnest($8::varchar[]), unnest($9::text[]),
             unnest($10::smallint[]), unnest($11::smallint[]), unnest($12::smallint[]),
             unnest($13::text[]),  unnest($14::boolean[])
           RETURNING delivery_id`,
          [
            d_inningsId, d_overNum, d_ballNum,
            d_batterKey, d_batterName, d_bowlerKey, d_bowlerName,
            d_nsKey, d_nsName,
            d_runsBatter, d_runsExtras, d_runsTotal, d_extraType, d_isWicket,
          ],
        );

        // Insert wickets
        for (const pw of pendingWickets) {
          const deliveryId = BigInt(delRows[pw.ballIndex].delivery_id);
          await client.query(
            `INSERT INTO wickets(delivery_id, player_out_key, player_out_name, kind, fielders)
             VALUES($1,$2,$3,$4,$5)`,
            [deliveryId, pw.playerOutKey, pw.playerOutName, pw.kind, pw.fielders],
          );
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`  ✗ match ${matchId}:`, (err as Error).message);
    }

    done++;
    if (done % 100 === 0) {
      console.log(`  ${done}/${allMatches.length} matches loaded`);
    }
  }

  console.log(`\nDone. ${done} matches loaded.`);
  await client.end();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
