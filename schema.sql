-- IPL Database Schema
-- Cricsheet ball-by-ball data for 1243 IPL matches (2008–2026)

CREATE TABLE seasons (
  season TEXT PRIMARY KEY
);

CREATE TABLE teams (
  team_id  SERIAL PRIMARY KEY,
  name     TEXT NOT NULL UNIQUE
);

CREATE TABLE venues (
  venue_id SERIAL PRIMARY KEY,
  name     TEXT NOT NULL UNIQUE,
  city     TEXT
);

CREATE TABLE players (
  player_key VARCHAR(16) PRIMARY KEY,
  name       TEXT NOT NULL
);

CREATE TABLE matches (
  match_id        INTEGER PRIMARY KEY,  -- cricsheet file ID
  season          TEXT    NOT NULL REFERENCES seasons(season),
  match_date      DATE    NOT NULL,
  venue_id        INTEGER REFERENCES venues(venue_id),
  team1_id        INTEGER NOT NULL REFERENCES teams(team_id),
  team2_id        INTEGER NOT NULL REFERENCES teams(team_id),
  toss_winner_id  INTEGER REFERENCES teams(team_id),
  toss_decision   TEXT,                 -- 'bat' or 'field'
  outcome_type    TEXT    NOT NULL,     -- 'winner', 'tie', 'no result'
  winner_id       INTEGER REFERENCES teams(team_id),
  win_by_runs     INTEGER,
  win_by_wickets  INTEGER,
  win_method      TEXT,                 -- 'D/L' when applicable
  eliminator_id   INTEGER REFERENCES teams(team_id),  -- team that won the super-over tiebreaker
  player_of_match TEXT[],
  match_number    INTEGER,
  event_name      TEXT    NOT NULL DEFAULT 'Indian Premier League',
  overs           INTEGER NOT NULL DEFAULT 20
);

CREATE TABLE match_officials (
  match_id INTEGER NOT NULL REFERENCES matches(match_id),
  role     TEXT    NOT NULL,  -- 'umpire', 'tv umpire', 'reserve umpire', 'match referee'
  name     TEXT    NOT NULL,
  PRIMARY KEY (match_id, role, name)
);

CREATE TABLE match_players (
  match_id    INTEGER NOT NULL REFERENCES matches(match_id),
  team_id     INTEGER NOT NULL REFERENCES teams(team_id),
  player_key  VARCHAR(16),
  player_name TEXT    NOT NULL,
  PRIMARY KEY (match_id, team_id, player_name)
);

CREATE TABLE innings (
  innings_id      SERIAL  PRIMARY KEY,
  match_id        INTEGER NOT NULL REFERENCES matches(match_id),
  innings_number  SMALLINT NOT NULL,  -- 1 = batting first, 2 = chasing; 3+ for super overs
  team_id         INTEGER NOT NULL REFERENCES teams(team_id),
  super_over      BOOLEAN NOT NULL DEFAULT FALSE,
  target_runs     INTEGER,
  target_overs    NUMERIC(5,1),
  total_runs      INTEGER NOT NULL DEFAULT 0,
  total_wickets   SMALLINT NOT NULL DEFAULT 0,
  legal_balls     INTEGER NOT NULL DEFAULT 0,
  extras          INTEGER NOT NULL DEFAULT 0,
  extras_wide     INTEGER NOT NULL DEFAULT 0,
  extras_no_ball  INTEGER NOT NULL DEFAULT 0,
  extras_bye      INTEGER NOT NULL DEFAULT 0,
  extras_leg_bye  INTEGER NOT NULL DEFAULT 0,
  extras_penalty  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (match_id, innings_number)
);

CREATE TABLE deliveries (
  delivery_id      BIGSERIAL PRIMARY KEY,
  innings_id       INTEGER   NOT NULL REFERENCES innings(innings_id),
  over_number      SMALLINT  NOT NULL,  -- 0-indexed: 0 = 1st over, 19 = 20th over
  ball_number      SMALLINT  NOT NULL,  -- 1-indexed within over, includes wides/no-balls
  batter_key       VARCHAR(16),
  batter_name      TEXT      NOT NULL,
  bowler_key       VARCHAR(16),
  bowler_name      TEXT      NOT NULL,
  non_striker_key  VARCHAR(16),
  non_striker_name TEXT      NOT NULL,
  runs_batter      SMALLINT  NOT NULL DEFAULT 0,
  runs_extras      SMALLINT  NOT NULL DEFAULT 0,
  runs_total       SMALLINT  NOT NULL DEFAULT 0,
  extra_type       TEXT,                 -- 'wide' | 'noball' | 'bye' | 'legbye' | 'penalty' | NULL
  is_wicket        BOOLEAN   NOT NULL DEFAULT FALSE,
  -- computed columns
  phase            TEXT GENERATED ALWAYS AS (
    CASE
      WHEN over_number BETWEEN 0 AND 5   THEN 'powerplay'
      WHEN over_number BETWEEN 6 AND 14  THEN 'middle'
      ELSE                                    'death'
    END
  ) STORED,
  is_dot_ball      BOOLEAN GENERATED ALWAYS AS (runs_total = 0)         STORED,
  is_boundary      BOOLEAN GENERATED ALWAYS AS (runs_batter IN (4, 6))  STORED,
  is_four          BOOLEAN GENERATED ALWAYS AS (runs_batter = 4)        STORED,
  is_six           BOOLEAN GENERATED ALWAYS AS (runs_batter = 6)        STORED
);

CREATE TABLE wickets (
  wicket_id       SERIAL  PRIMARY KEY,
  delivery_id     BIGINT  NOT NULL REFERENCES deliveries(delivery_id),
  player_out_key  VARCHAR(16),
  player_out_name TEXT    NOT NULL,
  kind            TEXT    NOT NULL,  -- 'caught', 'bowled', 'run out', 'lbw', 'stumped', etc.
  fielders        TEXT[]             -- fielder names involved in dismissal
);

-- Indexes for common analytics queries
CREATE INDEX idx_matches_season         ON matches(season);
CREATE INDEX idx_matches_team1          ON matches(team1_id);
CREATE INDEX idx_matches_team2          ON matches(team2_id);
CREATE INDEX idx_matches_winner         ON matches(winner_id);
CREATE INDEX idx_innings_match          ON innings(match_id);
CREATE INDEX idx_innings_team           ON innings(team_id);
CREATE INDEX idx_deliveries_innings     ON deliveries(innings_id);
CREATE INDEX idx_deliveries_batter      ON deliveries(batter_name);
CREATE INDEX idx_deliveries_bowler      ON deliveries(bowler_name);
CREATE INDEX idx_deliveries_phase       ON deliveries(phase);
CREATE INDEX idx_deliveries_is_wicket   ON deliveries(is_wicket) WHERE is_wicket;
CREATE INDEX idx_deliveries_is_six      ON deliveries(is_six) WHERE is_six;
CREATE INDEX idx_deliveries_is_four     ON deliveries(is_four) WHERE is_four;
CREATE INDEX idx_wickets_delivery       ON wickets(delivery_id);
CREATE INDEX idx_wickets_player_out     ON wickets(player_out_name);
CREATE INDEX idx_wickets_kind           ON wickets(kind);
CREATE INDEX idx_match_players_match    ON match_players(match_id);
CREATE INDEX idx_match_players_player   ON match_players(player_name);
