// Postgres helpers for arxiv-mail-reader.
//
// All queries are scoped by user_id, which is resolved from the
// X-User-Email header (set by the client; we look up or create the row).
//
// If DATABASE_URL isn't set the export is a no-op `db.enabled === false`
// and the server simply doesn't mount the /api/db/* routes.

import pg from 'pg';
import { hashPassword, verifyPassword, newSessionToken, hashSessionToken } from './auth.mjs';
import { detectOrganization } from './organizations.mjs';
import { FIGURE_CACHE_VERSION } from './paperThumbnail.mjs';
import { decryptImapConfig, encryptImapConfig } from './imapCredentials.mjs';

const { Pool } = pg;

// Shared projection for paper rows returned by feed/search-style queries.
const PAPER_COLS = `id, arxiv_id, title, authors, author_list, categories,
              abstract, comments, url, pdf_url, size, date, email_id,
              digest_subject, digest_date, source,
               file_path, file_size, mime_type, original_filename, uploaded_at,
               (full_text IS NOT NULL) AS has_full_text,
               COALESCE(full_text_chars, 0) AS full_text_chars,
              organization,
               (thumbnail_figures IS NOT NULL AND thumbnail_version=${FIGURE_CACHE_VERSION}) AS thumbnail_checked,
               (thumbnail_version=${FIGURE_CACHE_VERSION} AND COALESCE(jsonb_array_length(thumbnail_figures), 0) > 0) AS thumbnail_has_image`;

// Author-directory pages are expensive to aggregate (one row per author per
// paper), so keep short-lived per-user results around while someone browses.
const authorDirectoryCache = new Map();
const AUTHOR_CACHE_TTL_MS = 60_000;
const AUTHOR_CACHE_MAX = 120;

// Interest keywords are derived from the user's favourites and the library's
// word frequencies; both change slowly, so cache them for a few minutes.
const interestKeywordCache = new Map();
const INTEREST_CACHE_TTL_MS = 5 * 60_000;

// Sign-ins stay valid for a year, and every authenticated request inside the
// last ~35 days of that window pushes the expiry back to a full year, so
// people who keep using the app are never signed out.
const SESSION_DAYS = 365;
const SESSION_RENEW_WITHIN_DAYS = 330;

let pool = null;

export const db = {
  get enabled() { return !!pool; },

  async init() {
    const url = process.env.DATABASE_URL;
    if (!url) {
      console.log('[db] DATABASE_URL not set — server will run without Postgres backing store');
      return false;
    }
    pool = new Pool({ connectionString: url, max: 10 });
    try {
      const r = await pool.query('SELECT 1');
      if (r.rows.length === 1) {
        console.log('[db] connected to Postgres');
        // Ensure columns for locally-uploaded paper PDFs exist. Idempotent, so
        // it works on a fresh DB and on an existing one without a manual
        // `npm run db:migrate` (initdb migrations only run on a fresh volume).
        await pool.query(`
          ALTER TABLE papers
            ADD COLUMN IF NOT EXISTS file_path         text,
            ADD COLUMN IF NOT EXISTS file_size         bigint,
            ADD COLUMN IF NOT EXISTS mime_type         text,
            ADD COLUMN IF NOT EXISTS original_filename text,
            ADD COLUMN IF NOT EXISTS uploaded_at       timestamptz,
            ADD COLUMN IF NOT EXISTS full_text         text,
            ADD COLUMN IF NOT EXISTS full_text_chars   integer,
            ADD COLUMN IF NOT EXISTS full_text_at      timestamptz,
            ADD COLUMN IF NOT EXISTS organization            text,
            ADD COLUMN IF NOT EXISTS organization_checked_at timestamptz,
            ADD COLUMN IF NOT EXISTS thumbnail_path           text,
            ADD COLUMN IF NOT EXISTS thumbnail_checked_at     timestamptz,
            ADD COLUMN IF NOT EXISTS thumbnail_has_image      boolean,
            ADD COLUMN IF NOT EXISTS thumbnail_figures        jsonb,
            ADD COLUMN IF NOT EXISTS thumbnail_version        integer NOT NULL DEFAULT 0
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_papers_user_file
            ON papers (user_id) WHERE file_path IS NOT NULL
        `);
        // Author overlap lookups for the personalised dashboard feed (papers
        // by authors of liked/saved papers). Author names vary in casing
        // between papers, so match on a normalised copy of the array; the GIN
        // index keeps `&&` fast across the whole library.
        await pool.query(`
          CREATE OR REPLACE FUNCTION lower_author_list(text[])
          RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
            SELECT coalesce(
              array_agg(lower(trim(a))) FILTER (WHERE length(trim(a)) > 0),
              '{}'::text[]
            )
            FROM unnest($1) a
          $$
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_papers_author_list_lower
            ON papers USING gin (lower_author_list(author_list))
        `);
        // Content-based feed signal: match inbox papers against the keywords
        // of the user's favourites. Expression index so no table rewrite.
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_papers_search_tsv
            ON papers USING gin (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(abstract, '')))
        `);
        // Company directory: group papers by the organisation detected from
        // their PDFs without scanning the whole library each time.
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_papers_user_org
            ON papers (user_id, organization) WHERE organization IS NOT NULL
        `);
        await pool.query(`DROP INDEX IF EXISTS idx_papers_author_list`);
        // "Liked" papers — a lightweight signal distinct from the library
        // (bookmark). Mirrors the library table. Idempotent so existing DBs
        // get it without a manual migration.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS likes (
            user_id   UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            paper_id  TEXT         NOT NULL,
            liked_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
            PRIMARY KEY (user_id, paper_id),
            FOREIGN KEY (user_id, paper_id) REFERENCES papers (user_id, id) ON DELETE CASCADE
          )
        `);
        // Authors the user explicitly follows. They get a strong boost in the
        // personalised feed even when none of their papers are liked/saved yet.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS favourite_authors (
            user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            author_key   TEXT        NOT NULL,
            display_name TEXT        NOT NULL,
            created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (user_id, author_key)
          )
        `);
        // Accounts: passwords live on the user row; sessions are opaque bearer
        // tokens stored as SHA-256 hashes with an expiry.
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash text`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS imap_config jsonb`);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT        PRIMARY KEY,
            user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            expires_at TIMESTAMPTZ NOT NULL
          )
        `);
        // One-time password reset tokens: stored as SHA-256 hashes, expire
        // after 30 minutes, and are consumed atomically on use.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS password_resets (
            token_hash TEXT        PRIMARY KEY,
            user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            expires_at TIMESTAMPTZ NOT NULL,
            used_at    TIMESTAMPTZ
          )
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets (user_id)
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id)
        `);
        // Per-paper comments shown in the dashboard feed.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS paper_comments (
            id         UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id    UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            paper_id   TEXT         NOT NULL,
            body       TEXT         NOT NULL,
            created_at TIMESTAMPTZ  NOT NULL DEFAULT now()
          )
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_paper_comments_user_paper
            ON paper_comments (user_id, paper_id, created_at)
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS ingest_jobs (
            id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id          UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            source_id        TEXT         NOT NULL,
            config           JSONB        NOT NULL,
            status           TEXT         NOT NULL DEFAULT 'queued'
                             CHECK (status IN ('queued','running','paused','completed','failed','cancelled')),
            slice_index      INTEGER      NOT NULL DEFAULT 0,
            page_start       INTEGER      NOT NULL DEFAULT 0,
            total_slices     INTEGER      NOT NULL DEFAULT 0,
            current_slice    TEXT         NOT NULL DEFAULT '',
            papers_found     BIGINT       NOT NULL DEFAULT 0,
            papers_added     BIGINT       NOT NULL DEFAULT 0,
            papers_skipped   BIGINT       NOT NULL DEFAULT 0,
            error            TEXT,
            error_details    JSONB,
            created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
            updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
            completed_at     TIMESTAMPTZ
          )
        `);
        await pool.query(`ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS error_details jsonb`);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_ingest_jobs_user_recent
            ON ingest_jobs (user_id, created_at DESC)
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_ingest_jobs_worker
            ON ingest_jobs (status, created_at ASC)
            WHERE status IN ('queued','running')
        `);
        return true;
      }
    } catch (e) {
      console.error('[db] connection failed:', e.message);
      pool = null;
      return false;
    }
  },

  // ----- user resolution -----

  // ----- accounts / sessions -----

  // First-run setup: optionally adopt an existing user row (so its papers keep
  // the same user_id) and give it a password if it has none.
  async ensureSeedUser({ email, password, legacyEmail }) {
    const target = String(email).trim().toLowerCase();
    const legacy = legacyEmail ? String(legacyEmail).trim().toLowerCase() : '';
    if (legacy && legacy !== target) {
      const exists = await pool.query(`SELECT id FROM users WHERE email=$1`, [target]);
      if (exists.rows.length === 0) {
        const moved = await pool.query(
          `UPDATE users SET email=$2 WHERE email=$1 RETURNING id`,
          [legacy, target],
        );
        if (moved.rows.length > 0) {
          console.log(`[auth] renamed existing user ${legacy} → ${target} (all papers kept)`);
        }
      }
    }
    const { rows } = await pool.query(
      `SELECT id, email, password_hash FROM users WHERE email=$1`, [target],
    );
    if (rows.length === 0) {
      await pool.query(
        `INSERT INTO users (email, password_hash) VALUES ($1,$2)`,
        [target, password ? hashPassword(password) : null],
      );
      return { email: target, created: true, passwordSet: true };
    }
    if (!rows[0].password_hash && password) {
      await pool.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [rows[0].id, hashPassword(password)]);
      return { email: target, created: false, passwordSet: true };
    }
    return { email: target, created: false, passwordSet: false };
  },

  async createUser(email, password) {
    const e = String(email).trim().toLowerCase();
    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1,$2) RETURNING id, email`,
      [e, hashPassword(password)],
    );
    return rows[0];
  },

  async authenticateUser(email, password) {
    const e = String(email || '').trim().toLowerCase();
    if (!e || !password) return null;
    const { rows } = await pool.query(
      `SELECT id, email, password_hash FROM users WHERE email=$1`, [e],
    );
    const row = rows[0];
    if (!row || !verifyPassword(password, row.password_hash)) return null;
    await pool.query(`UPDATE users SET last_seen=now() WHERE id=$1`, [row.id]);
    return { id: row.id, email: row.email };
  },

  async changePassword(userId, currentPassword, nextPassword) {
    const { rows } = await pool.query(`SELECT password_hash FROM users WHERE id=$1`, [userId]);
    if (!rows[0] || !verifyPassword(currentPassword, rows[0].password_hash)) return false;
    await pool.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [userId, hashPassword(nextPassword)]);
    // Changing the password invalidates other sessions.
    await pool.query(`DELETE FROM sessions WHERE user_id=$1`, [userId]);
    return true;
  },

  async findUserByEmail(email) {
    const { rows } = await pool.query(
      `SELECT id, email FROM users WHERE email=$1`,
      [String(email).trim().toLowerCase()],
    );
    return rows[0] ?? null;
  },

  /** Issue a one-time reset token (returns the raw token; only its hash is stored). */
  async createPasswordReset(userId) {
    const token = newSessionToken();
    await pool.query(`DELETE FROM password_resets WHERE user_id=$1 AND used_at IS NULL`, [userId]);
    await pool.query(
      `INSERT INTO password_resets (token_hash, user_id, expires_at)
       VALUES ($1,$2, now() + interval '30 minutes')`,
      [hashSessionToken(token), userId],
    );
    return token;
  },

  /**
   * Consume a reset token and set the new password. Returns the user when the
   * token was valid; the UPDATE ... RETURNING makes consumption atomic so a
   * token can never be used twice. All sessions are invalidated.
   */
  async consumePasswordReset(token, newPassword) {
    const { rows } = await pool.query(
      `UPDATE password_resets SET used_at=now()
        WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now()
        RETURNING user_id`,
      [hashSessionToken(String(token))],
    );
    const userId = rows[0]?.user_id;
    if (!userId) return null;
    await pool.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [userId, hashPassword(newPassword)]);
    await pool.query(`DELETE FROM sessions WHERE user_id=$1`, [userId]);
    await pool.query(`DELETE FROM password_resets WHERE user_id=$1 AND used_at IS NULL`, [userId]);
    const user = await pool.query(`SELECT email FROM users WHERE id=$1`, [userId]);
    return user.rows[0] ? { id: userId, email: user.rows[0].email } : null;
  },

  async createSession(userId, days = SESSION_DAYS) {
    const token = newSessionToken();
    await pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1,$2, now() + ($3::int * interval '1 day'))`,
      [hashSessionToken(token), userId, days],
    );
    return token;
  },

  async getSessionUser(token) {
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const { rows } = await pool.query(
      `SELECT s.user_id, s.expires_at, u.email
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash=$1 AND s.expires_at > now()`,
      [tokenHash],
    );
    const row = rows[0];
    if (!row) return null;
    // Sliding expiration: an active session is pushed back to a full
    // SESSION_DAYS. Only write when the session is getting old, so ordinary
    // API traffic doesn't cause an UPDATE on every request.
    const remainingMs = new Date(row.expires_at).getTime() - Date.now();
    if (remainingMs < SESSION_RENEW_WITHIN_DAYS * 86_400_000) {
      await pool.query(
        `UPDATE sessions SET expires_at = now() + ($2::int * interval '1 day') WHERE token_hash=$1`,
        [tokenHash, SESSION_DAYS],
      );
    }
    return { id: row.user_id, email: row.email };
  },

  async deleteSession(token) {
    if (!token) return;
    await pool.query(`DELETE FROM sessions WHERE token_hash=$1`, [hashSessionToken(token)]);
  },

  async getImapConfig(userId) {
    const { rows } = await pool.query(`SELECT imap_config FROM users WHERE id=$1`, [userId]);
    const encrypted = rows[0]?.imap_config;
    return encrypted ? decryptImapConfig(encrypted) : null;
  },

  async saveImapConfig(userId, config) {
    const encrypted = config ? encryptImapConfig(config) : null;
    await pool.query(
      `UPDATE users SET imap_config=$2::jsonb WHERE id=$1`,
      [userId, encrypted ? JSON.stringify(encrypted) : null],
    );
  },

  async userIdForEmail(email) {
    if (!email) throw new Error('email required');
    const e = String(email).trim().toLowerCase();
    // upsert + return id (no ON CONFLICT DO UPDATE -- we don't need to touch the row on lookup)
    const { rows } = await pool.query(
      `INSERT INTO users (email) VALUES ($1)
       ON CONFLICT (email) DO UPDATE SET last_seen = now()
       RETURNING id`,
      [e],
    );
    return rows[0].id;
  },

  // ----- papers -----

  // Paginated list. `limit <= 0` (or omitted) returns every paper, which keeps
  // older callers working. The total row count comes back with the page so the
  // client can show "N of M" and know whether more pages exist.
  async getPapers(userId, { limit = 0, offset = 0 } = {}) {
    // Never SELECT *: full_text can be megabytes per paper. The list only
    // needs a flag + size; the text itself is fetched per-paper on demand.
    const cols = `id, arxiv_id, title, authors, author_list, categories,
              abstract, comments, url, pdf_url, size, date, email_id,
              digest_subject, digest_date, source,
               file_path, file_size, mime_type, original_filename, uploaded_at,
               (full_text IS NOT NULL) AS has_full_text,
               COALESCE(full_text_chars, 0) AS full_text_chars,
               organization,
                (thumbnail_figures IS NOT NULL AND thumbnail_version=${FIGURE_CACHE_VERSION}) AS thumbnail_checked,
                (thumbnail_version=${FIGURE_CACHE_VERSION} AND COALESCE(jsonb_array_length(thumbnail_figures), 0) > 0) AS thumbnail_has_image`;
    const lim = Math.trunc(Number(limit) || 0);
    const off = Math.max(0, Math.trunc(Number(offset) || 0));

    // The list is paginated, but a paper the user explicitly kept (saved,
    // liked, imported, uploaded) must always be in the first window — otherwise
    // the Library/Liked panes silently lose anything older than the page.
    // Keep ids are read once and passed as an array: an EXISTS probe per row
    // made the first page ~3x slower.
    const { rows: keptRows } = await pool.query(
      `SELECT paper_id FROM library WHERE user_id=$1
       UNION
       SELECT paper_id FROM likes WHERE user_id=$1`,
      [userId],
    );
    const keptIds = keptRows.map(r => r.paper_id);
    const pinnedFirst = (param) => `(p.source IN ('import','upload') OR p.id = ANY(${param}::text[]))`;

    if (lim <= 0) {
      const { rows } = await pool.query(
        `SELECT ${cols} FROM papers p WHERE p.user_id=$1
         ORDER BY ${pinnedFirst('$2')} DESC, p.digest_date DESC, p.id DESC`,
        [userId, keptIds],
      );
      return { papers: rows.map(rowToPaper), total: rows.length };
    }

    const { rows } = await pool.query(
      `SELECT ${cols}, COUNT(*) OVER() AS total_count FROM papers p
       WHERE p.user_id=$1
       ORDER BY ${pinnedFirst('$4')} DESC, p.digest_date DESC, p.id DESC
       LIMIT $2 OFFSET $3`,
      [userId, lim, off, keptIds],
    );
    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    return { papers: rows.map(rowToPaper), total };
  },

  // Distinctive keywords from the titles of liked/saved papers, weighted
  // TF-IDF-style against the inbox: frequent in favourites but rare across the
  // library means a real interest, not a generic word like "learning". Powers
  // the content-based "interest" signal in the For you feed.
  async getInterestKeywords(userId) {
    const cached = interestKeywordCache.get(userId);
    if (cached && Date.now() - cached.at < INTEREST_CACHE_TTL_MS) return cached.keywords;
    const { rows } = await pool.query(
      `WITH favourites AS (
         SELECT paper_id FROM likes   WHERE user_id=$1
         UNION
         SELECT paper_id FROM library WHERE user_id=$1
       ), stats AS (
         -- Word -> how many favourite titles contain it. tsvector_to_array gives
         -- the same stemmed, stopword-free lexemes ts_stat would, without
         -- needing a literal SQL string (which breaks uuid parameter typing).
         SELECT word, count(*)::int AS ndoc
         FROM (
           SELECT DISTINCT f.paper_id,
                  unnest(tsvector_to_array(to_tsvector('english', coalesce(p.title, '')))) AS word
           FROM favourites f
           JOIN papers p ON p.user_id=$1 AND p.id=f.paper_id
         ) per_doc
         WHERE length(word) > 3
         GROUP BY word
       ), candidate_words AS (
         SELECT word, ndoc FROM stats
         WHERE length(word) > 3
         ORDER BY ndoc DESC, word
         LIMIT 80
       ), inbox AS (
         SELECT count(*)::float AS n FROM papers WHERE user_id=$1 AND source='email'
       )
       SELECT cw.word,
              (cw.ndoc * ln((i.n + 1) / (df.c + 1)))::float AS weight
       FROM candidate_words cw
       CROSS JOIN inbox i
       CROSS JOIN LATERAL (
         -- Capped count: once a word appears more often than the distinctiveness
         -- cutoff it is too common to be a signal, so stop counting early.
         SELECT count(*)::float AS c FROM (
           SELECT 1 FROM papers p
           WHERE p.user_id=$1 AND p.source='email'
             AND to_tsvector('english', coalesce(p.title, '') || ' ' || coalesce(p.abstract, ''))
                 @@ to_tsquery('english', cw.word)
           LIMIT greatest(25, (SELECT n FROM inbox) * 0.05)::int + 1
         ) capped
       ) df
       WHERE df.c BETWEEN 1 AND greatest(25, i.n * 0.05)
       ORDER BY weight DESC, cw.ndoc DESC
       LIMIT 10`,
      [userId],
    );
    const keywords = rows.map(r => ({ word: r.word, weight: Number(r.weight) }));
    interestKeywordCache.set(userId, { at: Date.now(), keywords });
    return keywords;
  },

  // Ranked feed combines three signals: tracker scores, author affinity
  // (papers by authors of liked/saved papers), and a content-based "interest"
  // push of unread inbox papers matching the favourites' distinctive keywords.
  async getRelevantPapers(userId, { limit = 10, offset = 0, author = '', seed = '' } = {}) {
    const cols = PAPER_COLS;
    const keywords = await this.getInterestKeywords(userId);
    const cte = `WITH enabled_trackers AS (
         SELECT id, name, min_score FROM trackers
          WHERE user_id=$1 AND enabled
       ), tracker_matches AS (
         SELECT s.paper_id, s.score, s.rationale, t.name AS tracker_name,
                row_number() OVER (
                  PARTITION BY s.paper_id
                  ORDER BY s.score DESC, s.ts DESC, t.name
                ) AS rank
         FROM paper_scores s
         JOIN enabled_trackers t ON t.id=s.tracker_id
         -- Skip scores left behind by papers that no longer exist.
         JOIN papers p ON p.id=s.paper_id AND p.user_id=$1
         WHERE s.user_id=$1 AND s.score>=t.min_score
       ), favourites AS (
         SELECT paper_id FROM likes   WHERE user_id=$1
         UNION
         SELECT paper_id FROM library WHERE user_id=$1
       ), fav_authors AS (
         -- Every author of a liked or saved paper, weighted by how many of the
         -- user's favourites they appear on. Explicitly followed authors get a
         -- fixed boost so their papers enter the feed immediately.
         SELECT author, sum(weight)::int AS weight
         FROM (
           SELECT lower(trim(a)) AS author, count(*)::int AS weight
           FROM favourites f
           JOIN papers p ON p.user_id=$1 AND p.id=f.paper_id
           CROSS JOIN LATERAL unnest(p.author_list) a
           WHERE length(trim(a)) > 0
           GROUP BY 1
           UNION ALL
           SELECT author_key, 3 FROM favourite_authors WHERE user_id=$1
         ) src
         GROUP BY author
       ), strong_authors AS (
         -- Authors on at least two favourites: a real recurring interest rather
         -- than a one-off collaboration or a common-name collision.
         SELECT * FROM fav_authors WHERE weight >= 2
       ), fav_author_names AS (
         SELECT array_agg(author) AS names FROM strong_authors
       ), author_matches AS (
         -- Papers sharing an author with the favourites. The expression GIN
         -- index on lower_author_list(author_list) keeps this cheap.
         SELECT p.id AS paper_id,
                count(sa.author)::int AS shared_authors,
                sum(sa.weight)::int AS author_weight,
                min(a) AS sample_author
         FROM papers p, fav_author_names fn
         CROSS JOIN LATERAL unnest(p.author_list) a
         JOIN strong_authors sa ON sa.author = lower(trim(a))
         WHERE p.user_id=$1 AND lower_author_list(p.author_list) && fn.names
           AND p.id NOT IN (SELECT paper_id FROM favourites)
         GROUP BY p.id
       ), author_filter AS (
         -- When the dashboard is filtered to one author, surface every paper
         -- they wrote, not only ones that also match a tracker.
         SELECT p.id AS paper_id,
                70 AS base_score,
                'author'::text AS kind,
                (SELECT min(a) FROM unnest(p.author_list) a
                  WHERE lower(trim(a)) = $2) AS label,
                NULL::text AS rationale
         FROM papers p
         WHERE $2 <> '' AND p.user_id=$1
           AND lower_author_list(p.author_list) && ARRAY[$2]::text[]
       ), interest_keywords AS (
         SELECT kw.word, kw.weight
         FROM unnest($3::text[], $4::float8[]) AS kw(word, weight)
       ), interest_matches AS (
         -- Content-based push: unread inbox papers whose title/abstract match
         -- the distinctive keywords of the user's favourites. The GIN index
         -- on the tsvector expression keeps each keyword lookup cheap, and the
         -- keywords were pre-filtered to rare-in-library terms.
         SELECT p.id AS paper_id,
                count(*)::int AS hits,
                sum(ik.weight)::float AS wsum,
                array_agg(ik.word ORDER BY ik.weight DESC) AS words,
                max(p.digest_date) AS newest
         FROM papers p
         JOIN interest_keywords ik
           ON to_tsvector('english', coalesce(p.title, '') || ' ' || coalesce(p.abstract, ''))
              @@ to_tsquery('english', ik.word)
         WHERE p.user_id=$1 AND p.source='email'
           AND p.id NOT IN (SELECT paper_id FROM favourites)
           AND NOT EXISTS (
             SELECT 1 FROM read_states rs WHERE rs.user_id=$1 AND rs.paper_id=p.id
           )
         GROUP BY p.id
       ), candidates AS (
         SELECT tm.paper_id,
                tm.score::int AS base_score,
                'tracker'::text AS kind,
                tm.tracker_name AS label,
                tm.rationale AS rationale
         FROM tracker_matches tm
         WHERE tm.rank=1
         UNION ALL
         SELECT am.paper_id,
                LEAST(95, 50 + am.shared_authors*6 + LEAST(25, am.author_weight*2))::int,
                'author'::text,
                am.sample_author,
                NULL::text
         FROM author_matches am
         WHERE am.shared_authors > 0
           AND NOT EXISTS (
             SELECT 1 FROM tracker_matches tm
             WHERE tm.paper_id=am.paper_id AND tm.rank=1
           )
         UNION ALL
         SELECT af.paper_id, af.base_score, af.kind, af.label, af.rationale
         FROM author_filter af
         UNION ALL
         SELECT im.paper_id,
                LEAST(88, 35 + im.hits*8 + LEAST(20, round(im.wsum)::int)
                  + CASE WHEN im.newest > now() - interval '30 days' THEN 6
                         WHEN im.newest > now() - interval '90 days' THEN 3
                         ELSE 0 END)::int,
                'interest'::text,
                'Interest match'::text,
                ('Similar to your favourites: ' || array_to_string(im.words[1:4], ', '))::text
         FROM interest_matches im
         WHERE im.hits > 0
       ), best AS (
         SELECT DISTINCT ON (paper_id) *
         FROM candidates
         ORDER BY paper_id, base_score DESC, kind
       )`;
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 10)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    const authorKey = String(author ?? '').trim().toLowerCase();
    const seedKey = String(seed ?? '').trim().slice(0, 32);
    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        `${cte}
         SELECT ${cols}, b.base_score AS relevance_score, b.kind AS relevance_source,
                b.label AS relevance_label, b.rationale AS relevance_rationale
         FROM best b
         JOIN papers p ON p.user_id=$1 AND p.id=b.paper_id
         WHERE $2 = '' OR lower_author_list(p.author_list) && ARRAY[$2]::text[]
         ${seedKey ? 'ORDER BY b.base_score DESC, md5(p.id || $7), p.id DESC' : 'ORDER BY b.base_score DESC, p.digest_date DESC, p.id DESC'}
         LIMIT $5 OFFSET $6`,
        [userId, authorKey, keywords.map(k => k.word), keywords.map(k => k.weight), lim, off, ...(seedKey ? [seedKey] : [])],
      ),
      pool.query(
        `${cte}
         SELECT count(*)::int AS total
         FROM best b
         JOIN papers p ON p.user_id=$1 AND p.id=b.paper_id
         WHERE $2 = '' OR lower_author_list(p.author_list) && ARRAY[$2]::text[]`,
        [userId, authorKey, keywords.map(k => k.word), keywords.map(k => k.weight)],
      ),
    ]);
    return {
      papers: rows.map(rowToPaper),
      total: Number(countRows[0]?.total ?? 0),
    };
  },

  // Most frequent authors across the user's liked and saved papers. Powers the
  // "Top authors" panel on the dashboard.
  async getTopAuthors(userId, { limit = 12 } = {}) {
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 12)));
    const { rows } = await pool.query(
      `WITH favourites AS (
         SELECT paper_id FROM likes   WHERE user_id=$1
         UNION
         SELECT paper_id FROM library WHERE user_id=$1
       )
       SELECT min(trim(a)) AS name,
              lower(trim(a)) AS key,
              count(*)::int AS count
       FROM favourites f
       JOIN papers p ON p.user_id=$1 AND p.id=f.paper_id
       CROSS JOIN LATERAL unnest(p.author_list) a
       WHERE length(trim(a)) > 0
       GROUP BY lower(trim(a))
       ORDER BY count DESC, name
       LIMIT $2`,
      [userId, lim],
    );
    return rows.map(r => ({ name: r.name, key: r.key, count: Number(r.count) }));
  },

  // Authors the user explicitly follows (manually added or liked in the
  // Authors view).
  async getFavouriteAuthors(userId) {
    const { rows } = await pool.query(
      `SELECT display_name AS name, author_key AS key
       FROM favourite_authors
       WHERE user_id=$1
       ORDER BY display_name`,
      [userId],
    );
    return rows;
  },

  async addFavouriteAuthor(userId, name) {
    const display = String(name ?? '').trim().replace(/\s+/g, ' ');
    const key = display.toLowerCase();
    if (!key) throw new Error('Author name is required.');
    // Resolve the canonical spelling from the library when possible, so a
    // manually typed "yann lecun" follows "Yann LeCun" and matches his papers.
    const { rows: matches } = await pool.query(
      `SELECT min(a) AS name, lower(trim(a)) AS key
       FROM papers p
       CROSS JOIN LATERAL unnest(p.author_list) a
       WHERE p.user_id=$1
         AND lower_author_list(p.author_list) && ARRAY[$2]::text[]
         AND lower(trim(a)) = $2
       GROUP BY lower(trim(a))
       LIMIT 1`,
      [userId, key],
    );
    const canonical = matches[0] ?? { name: display, key };
    const { rows } = await pool.query(
      `INSERT INTO favourite_authors (user_id, author_key, display_name)
       VALUES ($1,$2,$3)
       ON CONFLICT (user_id, author_key)
       DO UPDATE SET display_name=EXCLUDED.display_name
       RETURNING display_name AS name, author_key AS key`,
      [userId, canonical.key, canonical.name],
    );
    authorDirectoryCache.clear();
    return rows[0];
  },

  async removeFavouriteAuthor(userId, key) {
    const normalised = String(key ?? '').trim().toLowerCase();
    if (!normalised) return;
    await pool.query(
      `DELETE FROM favourite_authors WHERE user_id=$1 AND author_key=$2`,
      [userId, normalised],
    );
    authorDirectoryCache.clear();
  },

  // Library-wide author directory, aggregated from the user's papers. Paginated
  // and searchable; results are cached briefly because the aggregation scans
  // every author on every paper.
  async getAllAuthors(userId, { query = '', limit = 24, offset = 0 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 24)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    const cacheKey = `${userId}|${q}|${lim}|${off}`;
    const cached = authorDirectoryCache.get(cacheKey);
    if (cached && Date.now() - cached.at < AUTHOR_CACHE_TTL_MS) return cached.value;

    const { rows } = await pool.query(
      `SELECT min(trim(a)) AS name,
              lower(trim(a)) AS key,
              count(*)::int AS papers
       FROM papers p
       CROSS JOIN LATERAL unnest(p.author_list) a
       WHERE p.user_id=$1 AND length(trim(a)) > 0
         AND ($2 = '' OR lower(trim(a)) LIKE '%' || $2 || '%')
       GROUP BY lower(trim(a))
       ORDER BY papers DESC, name
       LIMIT $3 OFFSET $4`,
      [userId, q, lim + 1, off],
    );
    const hasMore = rows.length > lim;
    const value = {
      authors: rows.slice(0, lim).map(r => ({
        name: r.name,
        key: r.key,
        papers: Number(r.papers),
      })),
      hasMore,
    };
    authorDirectoryCache.set(cacheKey, { at: Date.now(), value });
    if (authorDirectoryCache.size > AUTHOR_CACHE_MAX) {
      const oldest = [...authorDirectoryCache.entries()]
        .sort((a, b) => a[1].at - b[1].at)
        .slice(0, authorDirectoryCache.size - AUTHOR_CACHE_MAX);
      for (const [k] of oldest) authorDirectoryCache.delete(k);
    }
    return value;
  },

  // Papers written by one author, newest first. Used by the author detail view.
  async getAuthorPapers(userId, key, { limit = 20, offset = 0 } = {}) {
    const normalised = String(key ?? '').trim().toLowerCase();
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    if (!normalised) return { papers: [], total: 0 };
    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        `SELECT ${PAPER_COLS}
         FROM papers p
         WHERE p.user_id=$1 AND lower_author_list(p.author_list) && ARRAY[$2]::text[]
         ORDER BY p.digest_date DESC, p.id DESC
         LIMIT $3 OFFSET $4`,
        [userId, normalised, lim, off],
      ),
      pool.query(
        `SELECT count(*)::int AS total
         FROM papers p
         WHERE p.user_id=$1 AND lower_author_list(p.author_list) && ARRAY[$2]::text[]`,
        [userId, normalised],
      ),
    ]);
    return {
      papers: rows.map(rowToPaper),
      total: Number(countRows[0]?.total ?? 0),
    };
  },

  // Papers by any author the user explicitly follows, newest first. Powers the
  // dashboard's "Following" tab.
  async getFollowingPapers(userId, { limit = 10, offset = 0 } = {}) {
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 10)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    const { rows: keys } = await pool.query(
      `SELECT author_key FROM favourite_authors WHERE user_id=$1`,
      [userId],
    );
    if (keys.length === 0) return { papers: [], total: 0 };
    const authorKeys = keys.map(r => r.author_key);
    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        `SELECT ${PAPER_COLS}
         FROM papers p
         WHERE p.user_id=$1 AND lower_author_list(p.author_list) && $2::text[]
         ORDER BY p.digest_date DESC, p.id DESC
         LIMIT $3 OFFSET $4`,
        [userId, authorKeys, lim, off],
      ),
      pool.query(
        `SELECT count(*)::int AS total
         FROM papers p
         WHERE p.user_id=$1 AND lower_author_list(p.author_list) && $2::text[]`,
        [userId, authorKeys],
      ),
    ]);
    return {
      papers: rows.map(rowToPaper),
      total: Number(countRows[0]?.total ?? 0),
    };
  },

  // Companies/labs detected from paper PDFs, ranked by how many papers in the
  // library they appear on.
  async getTopCompanies(userId, { query = '', limit = 24, offset = 0 } = {}) {
    const q = String(query ?? '').trim();
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 24)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    const { rows } = await pool.query(
      `SELECT organization AS name, count(*)::int AS papers
       FROM papers
       WHERE user_id=$1 AND organization IS NOT NULL AND organization <> ''
         AND ($2 = '' OR organization ILIKE '%' || $2 || '%')
       GROUP BY organization
       ORDER BY papers DESC, name
       LIMIT $3 OFFSET $4`,
      [userId, q, lim + 1, off],
    );
    const hasMore = rows.length > lim;
    return {
      companies: rows.slice(0, lim).map(r => ({ name: r.name, papers: Number(r.papers) })),
      hasMore,
    };
  },

  async getCompanyPapers(userId, name, { limit = 20, offset = 0 } = {}) {
    const company = String(name ?? '').trim();
    const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    if (!company) return { papers: [], total: 0 };
    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        `SELECT ${PAPER_COLS}
         FROM papers p
         WHERE p.user_id=$1 AND p.organization=$2
         ORDER BY p.digest_date DESC, p.id DESC
         LIMIT $3 OFFSET $4`,
        [userId, company, lim, off],
      ),
      pool.query(
        `SELECT count(*)::int AS total
         FROM papers p
         WHERE p.user_id=$1 AND p.organization=$2`,
        [userId, company],
      ),
    ]);
    return {
      papers: rows.map(rowToPaper),
      total: Number(countRows[0]?.total ?? 0),
    };
  },

  async getOrganizationCoverage(userId) {
    const { rows } = await pool.query(
      `SELECT count(*) FILTER (WHERE organization_checked_at IS NOT NULL)::int AS checked,
              count(*)::int AS total
       FROM papers WHERE user_id=$1`,
      [userId],
    );
    return { checked: Number(rows[0]?.checked ?? 0), total: Number(rows[0]?.total ?? 0) };
  },

  // Recent papers whose first page has not been read yet. Papers with stored
  // full text can be classified without another download.
  async getOrganizationScanCandidates(userId, limit = 10) {
    const lim = Math.min(25, Math.max(1, Math.trunc(Number(limit) || 10)));
    const { rows } = await pool.query(
      `SELECT id, arxiv_id, left(full_text, 4000) AS full_text
       FROM papers
       WHERE user_id=$1 AND organization_checked_at IS NULL
         AND (
           full_text IS NOT NULL
           OR arxiv_id ~ '^(\\d{4}\\.\\d{4,5}|[a-z-]+(\\.[A-Z]{2})?/\\d{7})(v\\d+)?$'
         )
       ORDER BY digest_date DESC
       LIMIT $2`,
      [userId, lim],
    );
    return rows.map(r => ({ id: r.id, arxivId: r.arxiv_id, fullText: r.full_text }));
  },

  // Library-wide aggregates for the Dashboard. The papers list is paginated, so
  // the client can no longer count everything itself; these queries scan only
  // the user's rows and return numbers, not paper bodies.
  async getStats(userId) {
    const [totals, reads, saves, cats, daily] = await Promise.all([
      pool.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE digest_date > now() - interval '30 days')::int AS last30,
                min(digest_date) AS first_date,
                max(digest_date) AS last_date
         FROM papers WHERE user_id=$1`,
        [userId],
      ),
      pool.query(`SELECT count(*)::int AS n FROM read_states WHERE user_id=$1`, [userId]),
      pool.query(`SELECT count(*)::int AS n FROM library WHERE user_id=$1`, [userId]),
      pool.query(
        `SELECT c AS category, count(*)::int AS count
         FROM papers p, unnest(p.categories) AS c
         WHERE p.user_id=$1
         GROUP BY c ORDER BY count DESC`,
        [userId],
      ),
      pool.query(
        `SELECT digest_date::date AS day, count(*)::int AS count
         FROM papers
         WHERE user_id=$1 AND digest_date > now() - interval '180 days'
         GROUP BY 1 ORDER BY 1`,
        [userId],
      ),
    ]);

    const t = totals.rows[0] ?? {};
    const total = t.total ?? 0;
    const read  = reads.rows[0]?.n ?? 0;
    const dayString = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

    return {
      total,
      read,
      unread: Math.max(0, total - read),
      saved: saves.rows[0]?.n ?? 0,
      last30: t.last30 ?? 0,
      firstDate: t.first_date ?? null,
      lastDate: t.last_date ?? null,
      categories: cats.rows.map(r => ({ category: r.category, count: r.count })),
      daily: daily.rows.map(r => ({ day: dayString(r.day), count: r.count })),
    };
  },

  // Existing rows for a set of arXiv IDs. Import uses this to dedupe against
  // the whole library, not just the page the client has loaded.
  async getExistingArxivIds(userId, arxivIds) {
    const ids = [...new Set((arxivIds ?? []).filter(Boolean))];
    if (ids.length === 0) return [];
    const { rows } = await pool.query(
      `SELECT DISTINCT regexp_replace(arxiv_id, 'v[0-9]+$', '') AS arxiv_id
       FROM papers
       WHERE user_id=$1 AND regexp_replace(arxiv_id, 'v[0-9]+$', '') = ANY($2::text[])`,
      [userId, ids.map(id => String(id).toLowerCase().replace(/v\d+$/i, ''))],
    );
    return rows.map(r => r.arxiv_id);
  },

  async upsertPapers(userId, papers) {
    if (papers.length === 0) return { inserted: 0, skipped: 0 };
    const client = await pool.connect();
    let inserted = 0;
    let skipped  = 0;
    try {
      // Fast path: one multi-row upsert per chunk (keyed on the (user_id, id)
      // PK). This turns "N papers = N round-trips" into N/CHUNK — the fix for
      // slow syncs / bulk imports, especially on a remote DB. If a chunk fails
      // (a bad row, or a different id colliding on the (user_id, arxiv_id)
      // unique constraint, which can't be handled by ON CONFLICT (id)), we fall
      // back to the per-row path for just that chunk so one row can't poison it.
      const CHUNK = 400;
      for (let i = 0; i < papers.length; i += CHUNK) {
        const chunk = papers.slice(i, i + CHUNK);
        try {
          const values = [];
          const params = [];
          for (const p of chunk) {
            const b = params.length;
            values.push(`($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10},$${b+11},$${b+12},$${b+13},$${b+14},$${b+15},$${b+16},$${b+17})`);
            params.push(
              p.id, userId, p.arxivId, p.title ?? '', p.authors ?? '', p.authorList ?? [], p.categories ?? [],
              p.abstract ?? '', p.comments ?? '', p.url ?? '', p.pdfUrl ?? '', p.size ?? '', p.date ?? '', p.emailId ?? '',
              p.digestSubject ?? '', p.digestDate ?? new Date().toISOString(), p.source ?? 'email',
            );
          }
          await client.query(
            `INSERT INTO papers (
               id, user_id, arxiv_id, title, authors, author_list, categories,
               abstract, comments, url, pdf_url, size, date, email_id,
               digest_subject, digest_date, source
             ) VALUES ${values.join(',')}
             ON CONFLICT (user_id, id) DO UPDATE SET
               arxiv_id=EXCLUDED.arxiv_id, title=EXCLUDED.title, authors=EXCLUDED.authors,
               author_list=EXCLUDED.author_list, categories=EXCLUDED.categories, abstract=EXCLUDED.abstract,
               comments=EXCLUDED.comments, url=EXCLUDED.url, pdf_url=EXCLUDED.pdf_url, size=EXCLUDED.size,
               date=EXCLUDED.date, email_id=EXCLUDED.email_id, digest_subject=EXCLUDED.digest_subject,
               digest_date=EXCLUDED.digest_date, source=EXCLUDED.source`,
            params,
          );
          inserted += chunk.length;
        } catch {
          const r = await upsertPapersPerRow(client, userId, chunk);
          inserted += r.inserted;
          skipped  += r.skipped;
        }
      }
      return { inserted, skipped };
    } finally {
      client.release();
    }
  },

  async updateAbstract(userId, paperId, abstract) {
    await pool.query(
      `UPDATE papers SET abstract=$3 WHERE user_id=$1 AND id=$2`,
      [userId, paperId, abstract],
    );
  },

  // ----- durable source ingestion jobs -----

  async createIngestJob(userId, sourceId, config, totalSlices) {
    const { rows } = await pool.query(
      `INSERT INTO ingest_jobs (user_id, source_id, config, total_slices)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [userId, sourceId, config, totalSlices],
    );
    return rowToIngestJob(rows[0]);
  },

  async listIngestJobs(userId, limit = 20) {
    const { rows } = await pool.query(
      `SELECT * FROM ingest_jobs WHERE user_id=$1
       ORDER BY created_at DESC LIMIT $2`,
      [userId, Math.max(1, Math.min(100, Number(limit) || 20))],
    );
    return rows.map(rowToIngestJob);
  },

  async getIngestJob(userId, id) {
    const { rows } = await pool.query(
      `SELECT * FROM ingest_jobs WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
    return rows[0] ? rowToIngestJob(rows[0]) : null;
  },

  async getIngestJobForWorker(id) {
    const { rows } = await pool.query(`SELECT * FROM ingest_jobs WHERE id=$1`, [id]);
    return rows[0] ? rowToIngestJob(rows[0]) : null;
  },

  async setIngestJobCurrentSlice(id, label) {
    const result = await pool.query(
      `UPDATE ingest_jobs SET current_slice=$2, updated_at=now()
       WHERE id=$1 AND status='running'`,
      [id, String(label ?? '').slice(0, 200)],
    );
    return (result.rowCount ?? 0) > 0;
  },

  async claimNextIngestJob() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT * FROM ingest_jobs WHERE status='queued'
         ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      if (!rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const result = await client.query(
        `UPDATE ingest_jobs SET status='running', error=NULL, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [rows[0].id],
      );
      await client.query('COMMIT');
      return rowToIngestJob(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  // Persist one source page and its cursor in the same transaction. On a
  // restart the worker either sees both the papers and next cursor, or neither.
  async commitIngestPage(jobId, papers, { sliceDone, nextStart, sliceLabel, totalSlices }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        `SELECT status, slice_index FROM ingest_jobs WHERE id=$1 FOR UPDATE`,
        [jobId],
      );
      if (!locked.rows[0] || ['cancelled', 'completed', 'failed'].includes(locked.rows[0].status)) {
        await client.query('COMMIT');
        return { inserted: 0, skipped: papers.length };
      }

      let inserted = 0;
      if (papers.length) {
        const params = [];
        const values = papers.map(p => {
          const b = params.length;
          params.push(
            p.id, p.userId, p.arxivId, p.title ?? '', p.authors ?? '', p.authorList ?? [], p.categories ?? [],
            p.abstract ?? '', p.comments ?? '', p.url ?? '', p.pdfUrl ?? '', p.size ?? '', p.date ?? '',
            p.emailId ?? '', p.digestSubject ?? '', p.digestDate ?? new Date().toISOString(), p.source ?? 'import',
          );
          return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10},$${b+11},$${b+12},$${b+13},$${b+14},$${b+15},$${b+16},$${b+17})`;
        });
        const result = await client.query(
          `INSERT INTO papers (
             id,user_id,arxiv_id,title,authors,author_list,categories,abstract,comments,
             url,pdf_url,size,date,email_id,digest_subject,digest_date,source
           ) VALUES ${values.join(',')}
           ON CONFLICT DO NOTHING RETURNING id`,
          params,
        );
        inserted = result.rowCount ?? 0;
      }

      const current = locked.rows[0];
      const nextSliceIndex = Number(current.slice_index) + (sliceDone ? 1 : 0);
      const finished = nextSliceIndex >= totalSlices;
      await client.query(
        `UPDATE ingest_jobs SET
           slice_index=$2,
           page_start=$3,
           current_slice=$4,
           papers_found=papers_found+$5,
           papers_added=papers_added+$6,
           papers_skipped=papers_skipped+$7,
           total_slices=$8,
           status=CASE WHEN $9 THEN 'completed' ELSE status END,
           completed_at=CASE WHEN $9 THEN now() ELSE completed_at END,
           updated_at=now()
         WHERE id=$1`,
        [
          jobId,
          nextSliceIndex,
          sliceDone ? 0 : nextStart,
          sliceLabel,
          papers.length,
          inserted,
          papers.length - inserted,
          totalSlices,
          finished,
        ],
      );
      await client.query('COMMIT');
      return { inserted, skipped: papers.length - inserted };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  async completeIngestJob(id) {
    await pool.query(
      `UPDATE ingest_jobs SET status='completed', completed_at=now(), updated_at=now()
       WHERE id=$1 AND status='running'`,
      [id],
    );
  },

  async failIngestJob(id, message, details = null) {
    await pool.query(
      `UPDATE ingest_jobs SET status='failed', error=$2, error_details=$3, updated_at=now()
       WHERE id=$1 AND status='running'`,
      [id, String(message ?? 'Import failed').slice(0, 2000), details],
    );
  },

  async updateIngestJobState(userId, id, action) {
    const transitions = {
      pause:   { from: ['queued', 'running'], to: 'paused' },
      resume:  { from: ['paused', 'failed'], to: 'queued' },
      cancel:  { from: ['queued', 'running', 'paused', 'failed'], to: 'cancelled' },
    };
    const transition = transitions[action];
    if (!transition) return null;
    const { rows } = await pool.query(
      `UPDATE ingest_jobs SET status=$4,
         error=CASE WHEN $4='queued' THEN NULL ELSE error END,
         error_details=CASE WHEN $4='queued' THEN NULL ELSE error_details END,
         updated_at=now()
       WHERE user_id=$1 AND id=$2 AND status=ANY($3::text[])
         AND ($4 <> 'queued' OR status <> 'failed'
              OR COALESCE((error_details->>'resumeAfter')::timestamptz, now()) <= now())
       RETURNING *`,
      [userId, id, transition.from, transition.to],
    );
    if (rows[0]) return rowToIngestJob(rows[0]);
    return this.getIngestJob(userId, id);
  },

  async recoverInterruptedIngestJobs() {
    const result = await pool.query(
      `UPDATE ingest_jobs SET status='queued', updated_at=now()
       WHERE status='running'`,
    );
    return result.rowCount ?? 0;
  },

  async getPaper(userId, id) {
    const { rows } = await pool.query(
      `SELECT id, arxiv_id, title, authors, author_list, categories,
              abstract, comments, url, pdf_url, size, date, email_id,
              digest_subject, digest_date, source,
              file_path, file_size, mime_type, original_filename, uploaded_at,
              (full_text IS NOT NULL) AS has_full_text,
              COALESCE(full_text_chars, 0) AS full_text_chars,
              organization,
              (thumbnail_figures IS NOT NULL AND thumbnail_version=${FIGURE_CACHE_VERSION}) AS thumbnail_checked,
              (thumbnail_version=${FIGURE_CACHE_VERSION} AND COALESCE(jsonb_array_length(thumbnail_figures), 0) > 0) AS thumbnail_has_image
       FROM papers WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
    return rows[0] ? rowToPaper(rows[0]) : null;
  },

  async searchPapers(userId, query, { limit = 100, offset = 0 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    if (q.length < 2) return { papers: [], total: 0 };
    const lim = Math.max(1, Math.min(250, Math.trunc(Number(limit) || 100)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    const where = `user_id=$1 AND (
      strpos(lower(title), $2) > 0 OR
      strpos(lower(authors), $2) > 0 OR
      EXISTS (SELECT 1 FROM unnest(author_list) AS authors(author) WHERE strpos(lower(author), $2) > 0) OR
      strpos(lower(abstract), $2) > 0 OR
      strpos(lower(arxiv_id), $2) > 0
    )`;
    const [countResult, papersResult] = await Promise.all([
      pool.query(`SELECT count(*)::int AS total FROM papers WHERE ${where}`, [userId, q]),
      pool.query(
        `SELECT id, arxiv_id, title, authors, author_list, categories,
                abstract, comments, url, pdf_url, size, date, email_id,
                digest_subject, digest_date, source,
                file_path, file_size, mime_type, original_filename, uploaded_at,
                (full_text IS NOT NULL) AS has_full_text,
                COALESCE(full_text_chars, 0) AS full_text_chars,
                organization,
                (thumbnail_figures IS NOT NULL AND thumbnail_version=${FIGURE_CACHE_VERSION}) AS thumbnail_checked,
                (thumbnail_version=${FIGURE_CACHE_VERSION} AND COALESCE(jsonb_array_length(thumbnail_figures), 0) > 0) AS thumbnail_has_image
         FROM papers WHERE ${where}
         ORDER BY digest_date DESC, id DESC
         LIMIT $3 OFFSET $4`,
        [userId, q, lim, off],
      ),
    ]);
    return {
      papers: papersResult.rows.map(rowToPaper),
      total: countResult.rows[0]?.total ?? 0,
    };
  },

  async attachFileToPaper(userId, id, file) {
    await pool.query(
      `UPDATE papers
       SET file_path=$3, file_size=$4, mime_type=$5, original_filename=$6, uploaded_at=now()
       WHERE user_id=$1 AND id=$2`,
      [userId, id, file.path, file.size, file.mimetype, file.originalname],
    );
  },

  async clearPaperFile(userId, id) {
    await pool.query(
      `UPDATE papers
       SET file_path=NULL, file_size=NULL, mime_type=NULL, original_filename=NULL, uploaded_at=NULL
       WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
  },

  // Extracted plain text (from the cached PDF) is kept in its own column so
  // it can be searched / fed to AI without re-downloading or re-parsing.
  async setPaperFullText(userId, id, text) {
    // Postgres `text` rejects U+0000 — strip any that survived the extractor
    // rather than losing the whole document to an insert error.
    const body  = String(text ?? '').replace(/\u0000/g, '');
    const chars = body.length;
    await pool.query(
      `UPDATE papers
       SET full_text=$3, full_text_chars=$4, full_text_at=now(),
           organization=COALESCE(organization, $5),
           organization_checked_at=COALESCE(organization_checked_at, now())
       WHERE user_id=$1 AND id=$2`,
      [userId, id, body, chars, detectOrganization(body)],
    );
    return chars;
  },

  async getPaperThumbnail(userId, id) {
    const { rows } = await pool.query(
      `SELECT thumbnail_figures, thumbnail_version,
              (thumbnail_figures IS NOT NULL) AS checked
       FROM papers WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
    if (!rows[0]) return null;
    return {
      figures: rows[0].thumbnail_figures ?? null,
      hasImage: Array.isArray(rows[0].thumbnail_figures) && rows[0].thumbnail_figures.length > 0,
      checked: !!rows[0].checked,
      version: Number(rows[0].thumbnail_version ?? 0),
    };
  },

  async setPaperThumbnail(userId, id, figures, version = 2) {
    const list = Array.isArray(figures) ? figures : [];
    await pool.query(
      `UPDATE papers
       SET thumbnail_path=NULL, thumbnail_figures=$3::jsonb,
           thumbnail_has_image=$4, thumbnail_checked_at=now(), thumbnail_version=$5
       WHERE user_id=$1 AND id=$2`,
      [userId, id, JSON.stringify(list), list.length > 0, version],
    );
  },

  // Organization lookups (company/lab from the PDF's first page). A paper is
  // "checked" once we've read its first page, even if no company was found, so
  // it isn't downloaded again.
  async getOrganizations(userId, ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const { rows } = await pool.query(
      `SELECT id, arxiv_id, organization, organization_checked_at
       FROM papers WHERE user_id=$1 AND id = ANY($2::text[])`,
      [userId, ids],
    );
    return rows.map(r => ({
      id: r.id,
      arxivId: r.arxiv_id,
      organization: r.organization ?? null,
      checked: !!r.organization_checked_at,
    }));
  },

  async setOrganization(userId, id, organization) {
    await pool.query(
      `UPDATE papers SET organization=$3, organization_checked_at=now()
       WHERE user_id=$1 AND id=$2`,
      [userId, id, organization ?? null],
    );
  },

  async getPaperFullText(userId, id) {
    const { rows } = await pool.query(
      `SELECT full_text, full_text_chars, full_text_at, file_path, original_filename
       FROM papers WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      text:       r.full_text ?? '',
      ready:      r.full_text != null,
      chars:      r.full_text_chars ?? (r.full_text ? r.full_text.length : 0),
      extractedAt: r.full_text_at ? new Date(r.full_text_at).getTime() : null,
      hasFile:    !!r.file_path,
      originalFilename: r.original_filename ?? null,
    };
  },

  async clearPaperText(userId, id) {
    await pool.query(
      `UPDATE papers
       SET full_text=NULL, full_text_chars=NULL, full_text_at=NULL
       WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
  },

  // ----- library -----

  async getLibrary(userId) {
    const { rows } = await pool.query(
      `SELECT paper_id, saved_at FROM library WHERE user_id=$1`,
      [userId],
    );
    return rows.map(r => ({ paperId: r.paper_id, savedAt: r.saved_at }));
  },

  async savePaper(userId, paperId) {
    // The FK to papers means a library row can only exist if the paper
    // row exists. During a bulk migration the library list may include
    // ids whose paper rows were skipped (e.g. dedup'd duplicates), so we
    // tolerate the foreign-key violation and report it back to the caller.
    try {
      const r = await pool.query(
        `INSERT INTO library (user_id, paper_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING
         RETURNING paper_id`,
        [userId, paperId],
      );
      return { saved: r.rowCount > 0, reason: r.rowCount > 0 ? 'inserted' : 'already_saved' };
    } catch (e) {
      if (e.code === '23503') {
        console.warn(`[db] library save skipped: no paper row for id=${paperId}`);
        return { saved: false, reason: 'no_paper' };
      }
      throw e;
    }
  },

  async unsavePaper(userId, paperId) {
    await pool.query(`DELETE FROM library WHERE user_id=$1 AND paper_id=$2`, [userId, paperId]);
  },

  // ----- likes (distinct from library) -----

  async getLikes(userId) {
    const { rows } = await pool.query(
      `SELECT paper_id, liked_at FROM likes WHERE user_id=$1`,
      [userId],
    );
    return rows.map(r => ({ paperId: r.paper_id, likedAt: r.liked_at }));
  },

  async likePaper(userId, paperId) {
    try {
      const r = await pool.query(
        `INSERT INTO likes (user_id, paper_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING
         RETURNING paper_id`,
        [userId, paperId],
      );
      return { liked: r.rowCount > 0, reason: r.rowCount > 0 ? 'inserted' : 'already_liked' };
    } catch (e) {
      if (e.code === '23503') {
        console.warn(`[db] like skipped: no paper row for id=${paperId}`);
        return { liked: false, reason: 'no_paper' };
      }
      throw e;
    }
  },

  async unlikePaper(userId, paperId) {
    await pool.query(`DELETE FROM likes WHERE user_id=$1 AND paper_id=$2`, [userId, paperId]);
  },

  // ----- paper comments (dashboard feed) -----

  async getPaperComments(userId, paperId) {
    const { rows } = await pool.query(
      `SELECT id, paper_id, body, created_at
       FROM paper_comments
       WHERE user_id=$1 AND paper_id=$2
       ORDER BY created_at ASC`,
      [userId, paperId],
    );
    return rows.map(r => ({
      id: r.id,
      paperId: r.paper_id,
      body: r.body,
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    }));
  },

  async addPaperComment(userId, paperId, body) {
    const text = String(body ?? '').trim().slice(0, 4000);
    if (!text) throw new Error('Comment is empty.');
    const { rows } = await pool.query(
      `INSERT INTO paper_comments (user_id, paper_id, body)
       VALUES ($1,$2,$3)
       RETURNING id, paper_id, body, created_at`,
      [userId, paperId, text],
    );
    const r = rows[0];
    return {
      id: r.id,
      paperId: r.paper_id,
      body: r.body,
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    };
  },

  async deletePaperComment(userId, commentId) {
    const r = await pool.query(
      `DELETE FROM paper_comments WHERE user_id=$1 AND id=$2`,
      [userId, commentId],
    );
    return (r.rowCount ?? 0) > 0;
  },

  // Comment counts for a page of papers, in one query.
  async getCommentCounts(userId, paperIds) {
    if (!Array.isArray(paperIds) || paperIds.length === 0) return {};
    const { rows } = await pool.query(
      `SELECT paper_id, count(*)::int AS n
       FROM paper_comments
       WHERE user_id=$1 AND paper_id = ANY($2::text[])
       GROUP BY paper_id`,
      [userId, paperIds],
    );
    return Object.fromEntries(rows.map(r => [r.paper_id, r.n]));
  },

  // ----- read states -----

  async getReadIds(userId) {
    const { rows } = await pool.query(
      `SELECT paper_id FROM read_states WHERE user_id=$1`,
      [userId],
    );
    return rows.map(r => r.paper_id);
  },

  // Mark the whole library read in one statement — the client only holds a
  // window of papers, so it can't enumerate every id itself.
  async markAllRead(userId) {
    const r = await pool.query(
      `INSERT INTO read_states (user_id, paper_id)
       SELECT user_id, id FROM papers WHERE user_id=$1
       ON CONFLICT (user_id, paper_id) DO NOTHING`,
      [userId],
    );
    return r.rowCount ?? 0;
  },

  async setReadIds(userId, ids) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM read_states WHERE user_id=$1`, [userId]);
      if (ids.length > 0) {
        const values  = ids.map((_id, i) => `($1, $${i + 2})`).join(',');
        const params  = [userId, ...ids];
        await client.query(`INSERT INTO read_states (user_id, paper_id) VALUES ${values}`, params);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },

  // Incremental read-state updates. Opening a paper used to rewrite the whole
  // read_states table (tens of thousands of rows) on every click; these touch
  // only the papers that actually changed.
  async addReadIds(userId, ids) {
    if (!ids.length) return;
    // Postgres caps bind parameters at 65,535; chunk so "mark all read" on a
    // large inbox still works.
    const CHUNK = 5000;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk  = ids.slice(i, i + CHUNK);
      const values = chunk.map((_id, j) => `($1, $${j + 2})`).join(',');
      await pool.query(
        `INSERT INTO read_states (user_id, paper_id) VALUES ${values}
         ON CONFLICT (user_id, paper_id) DO NOTHING`,
        [userId, ...chunk],
      );
    }
  },

  async removeReadIds(userId, ids) {
    if (!ids.length) return;
    await pool.query(
      `DELETE FROM read_states WHERE user_id=$1 AND paper_id = ANY($2::text[])`,
      [userId, ids],
    );
  },

  // ----- trackers -----

  async getTrackers(userId) {
    const { rows } = await pool.query(
      `SELECT * FROM trackers WHERE user_id=$1 ORDER BY created_at`,
      [userId],
    );
    return rows.map(rowToTracker);
  },

  async upsertTracker(userId, t) {
    await pool.query(
      `INSERT INTO trackers (
         id, user_id, name, description, keywords, seed_arxiv_ids, enabled,
         color, min_score, auto_score_mode, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, to_timestamp($11/1000.0), to_timestamp($12/1000.0))
       ON CONFLICT (user_id, id) DO UPDATE SET
         name=$3, description=$4, keywords=$5, seed_arxiv_ids=$6, enabled=$7,
         color=$8, min_score=$9, auto_score_mode=$10, updated_at=to_timestamp($12/1000.0)`,
      [
        t.id, userId, t.name, t.description, t.keywords, t.seedArxivIds, t.enabled,
        t.color, t.minScore, t.autoScoreMode ?? 'manual', t.createdAt, t.updatedAt,
      ],
    );
  },

  async deleteTracker(userId, id) {
    await pool.query(`DELETE FROM trackers WHERE user_id=$1 AND id=$2`, [userId, id]);
  },

  // ----- scores -----

  async getScores(userId) {
    const { rows } = await pool.query(
      `SELECT paper_id, tracker_id, score, rationale, source, ts
       FROM paper_scores WHERE user_id=$1`,
      [userId],
    );
    return rows.map(r => ({
      id:        `${r.paper_id}:${r.tracker_id}`,
      paperId:   r.paper_id,
      trackerId: r.tracker_id,
      score:     r.score,
      rationale: r.rationale,
      source:    r.source,
      ts:        new Date(r.ts).getTime(),
    }));
  },

  async upsertScores(userId, scores) {
    if (scores.length === 0) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const s of scores) {
        await client.query(
          `INSERT INTO paper_scores (user_id, paper_id, tracker_id, score, rationale, source, ts)
           VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7/1000.0))
           ON CONFLICT (user_id, paper_id, tracker_id) DO UPDATE SET
             score=$4, rationale=$5, source=$6, ts=to_timestamp($7/1000.0)`,
          [userId, s.paperId, s.trackerId, s.score, s.rationale, s.source, s.ts],
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },

  async deleteScoresForTracker(userId, trackerId) {
    await pool.query(
      `DELETE FROM paper_scores WHERE user_id=$1 AND tracker_id=$2`,
      [userId, trackerId],
    );
  },

  // ----- books -----

  async getBooks(userId) {
    const { rows } = await pool.query(
      `SELECT * FROM books WHERE user_id=$1 ORDER BY updated_at DESC`,
      [userId],
    );
    return rows.map(rowToBook);
  },

  async upsertBook(userId, b) {
    await pool.query(
      `INSERT INTO books (
         id, user_id, title, authors, isbn, year, publisher, cover_url,
         abstract, notes, source_url, tags, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                 to_timestamp($13/1000.0), to_timestamp($14/1000.0))
       ON CONFLICT (user_id, id) DO UPDATE SET
         title=$3, authors=$4, isbn=$5, year=$6, publisher=$7, cover_url=$8,
         abstract=$9, notes=$10, source_url=$11, tags=$12, updated_at=to_timestamp($14/1000.0)`,
      [
        b.id, userId, b.title, b.authors ?? [], b.isbn ?? null, b.year ?? null,
        b.publisher ?? null, b.coverUrl ?? null, b.abstract ?? '', b.notes ?? '',
        b.sourceUrl ?? null, b.tags ?? [], b.createdAt, b.updatedAt,
      ],
    );
  },

  async deleteBook(userId, id) {
    await pool.query(`DELETE FROM books WHERE user_id=$1 AND id=$2`, [userId, id]);
  },

  async getBook(userId, id) {
    const { rows } = await pool.query(
      `SELECT * FROM books WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
    return rows[0] ? rowToBook(rows[0]) : null;
  },

  async attachFileToBook(userId, id, file) {
    await pool.query(
      `UPDATE books
       SET file_path=$3, file_size=$4, mime_type=$5, original_filename=$6,
           uploaded_at=now(), updated_at=now()
       WHERE user_id=$1 AND id=$2`,
      [userId, id, file.path, file.size, file.mimetype, file.originalname],
    );
  },

  async clearBookFile(userId, id) {
    await pool.query(
      `UPDATE books
       SET file_path=NULL, file_size=NULL, mime_type=NULL,
           original_filename=NULL, uploaded_at=NULL, updated_at=now()
       WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
  },

  // ----- documents (Writer drafts) -----

  async getDocuments(userId) {
    const { rows } = await pool.query(
      `SELECT * FROM documents WHERE user_id=$1 ORDER BY updated_at DESC`,
      [userId],
    );
    return rows.map(rowToDocument);
  },

  async getDocument(userId, id) {
    const { rows } = await pool.query(
      `SELECT * FROM documents WHERE user_id=$1 AND id=$2`,
      [userId, id],
    );
    return rows[0] ? rowToDocument(rows[0]) : null;
  },

  async upsertDocument(userId, d) {
    const wc = wordCount(d.content ?? '');
    await pool.query(
      `INSERT INTO documents (
         id, user_id, title, content, paper_refs, book_refs, tags, status,
         word_count, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
                 to_timestamp($10/1000.0), to_timestamp($11/1000.0))
       ON CONFLICT (user_id, id) DO UPDATE SET
         title=$3, content=$4, paper_refs=$5, book_refs=$6, tags=$7,
         status=$8, word_count=$9, updated_at=to_timestamp($11/1000.0)`,
      [
        d.id, userId, d.title ?? 'Untitled', d.content ?? '',
        d.paperRefs ?? [], d.bookRefs ?? [], d.tags ?? [], d.status ?? 'draft',
        wc, d.createdAt, d.updatedAt,
      ],
    );
  },

  async deleteDocument(userId, id) {
    await pool.query(`DELETE FROM documents WHERE user_id=$1 AND id=$2`, [userId, id]);
  },
};

function wordCount(s) {
  return String(s).trim() === '' ? 0 : String(s).trim().split(/\s+/).length;
}

// ----- collections -----

db.getCollections = async function (userId) {
  const colls = await pool.query(
    `SELECT * FROM collections WHERE user_id=$1 ORDER BY updated_at DESC`,
    [userId],
  );
  const items = await pool.query(
    `SELECT * FROM collection_items WHERE user_id=$1 ORDER BY position ASC, added_at ASC`,
    [userId],
  );
  const byColl = new Map();
  for (const r of items.rows) {
    const arr = byColl.get(r.collection_id) ?? [];
    arr.push({
      collectionId: r.collection_id,
      targetKind:   r.target_kind,
      targetId:     r.target_id,
      position:     r.position,
      status:       r.status,
      notes:        r.notes ?? '',
      addedAt:      new Date(r.added_at).getTime(),
    });
    byColl.set(r.collection_id, arr);
  }
  return colls.rows.map(r => ({
    id:          r.id,
    name:        r.name,
    description: r.description ?? '',
    color:       r.color,
    tags:        r.tags ?? [],
    kind:        r.kind,
    items:       byColl.get(r.id) ?? [],
    createdAt:   new Date(r.created_at).getTime(),
    updatedAt:   new Date(r.updated_at).getTime(),
  }));
};

db.upsertCollection = async function (userId, c) {
  await pool.query(
    `INSERT INTO collections (id, user_id, name, description, color, tags, kind,
       created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, to_timestamp($8/1000.0), to_timestamp($9/1000.0))
     ON CONFLICT (user_id, id) DO UPDATE SET
       name=$3, description=$4, color=$5, tags=$6, kind=$7,
       updated_at=to_timestamp($9/1000.0)`,
    [c.id, userId, c.name, c.description ?? '', c.color ?? 'blue', c.tags ?? [],
     c.kind ?? 'collection', c.createdAt, c.updatedAt],
  );
};

db.deleteCollection = async function (userId, id) {
  await pool.query(`DELETE FROM collections WHERE user_id=$1 AND id=$2`, [userId, id]);
};

db.addCollectionItem = async function (userId, item) {
  // Auto-position: take max+1 within the collection unless caller supplied one
  let pos = item.position;
  if (pos == null) {
    const r = await pool.query(
      `SELECT COALESCE(MAX(position)+1, 0) AS next FROM collection_items
       WHERE user_id=$1 AND collection_id=$2`,
      [userId, item.collectionId],
    );
    pos = r.rows[0].next;
  }
  await pool.query(
    `INSERT INTO collection_items (user_id, collection_id, target_kind, target_id,
       position, status, notes, added_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, now())
     ON CONFLICT (user_id, collection_id, target_kind, target_id) DO UPDATE SET
       position=$5, status=$6, notes=$7`,
    [userId, item.collectionId, item.targetKind, item.targetId, pos,
     item.status ?? 'unread', item.notes ?? ''],
  );
  await pool.query(
    `UPDATE collections SET updated_at=now() WHERE user_id=$1 AND id=$2`,
    [userId, item.collectionId],
  );
};

db.removeCollectionItem = async function (userId, collectionId, targetKind, targetId) {
  await pool.query(
    `DELETE FROM collection_items
     WHERE user_id=$1 AND collection_id=$2 AND target_kind=$3 AND target_id=$4`,
    [userId, collectionId, targetKind, targetId],
  );
  await pool.query(
    `UPDATE collections SET updated_at=now() WHERE user_id=$1 AND id=$2`,
    [userId, collectionId],
  );
};

db.updateCollectionItem = async function (userId, item) {
  await pool.query(
    `UPDATE collection_items
     SET status=COALESCE($5, status), notes=COALESCE($6, notes), position=COALESCE($7, position)
     WHERE user_id=$1 AND collection_id=$2 AND target_kind=$3 AND target_id=$4`,
    [userId, item.collectionId, item.targetKind, item.targetId,
     item.status ?? null, item.notes ?? null, item.position ?? null],
  );
};

// ----- links (cross-references) -----

db.getLinks = async function (userId) {
  const { rows } = await pool.query(
    `SELECT * FROM links WHERE user_id=$1 ORDER BY created_at DESC`, [userId],
  );
  return rows.map(r => ({
    sourceKind: r.source_kind,
    sourceId:   r.source_id,
    targetKind: r.target_kind,
    targetId:   r.target_id,
    rel:        r.rel,
    note:       r.note ?? '',
    createdAt:  new Date(r.created_at).getTime(),
  }));
};

db.addLink = async function (userId, link) {
  await pool.query(
    `INSERT INTO links (user_id, source_kind, source_id, target_kind, target_id, rel, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id, source_kind, source_id, target_kind, target_id, rel)
       DO UPDATE SET note=$7`,
    [userId, link.sourceKind, link.sourceId, link.targetKind, link.targetId,
     link.rel ?? 'related', link.note ?? ''],
  );
};

db.deleteLink = async function (userId, link) {
  await pool.query(
    `DELETE FROM links
     WHERE user_id=$1 AND source_kind=$2 AND source_id=$3
       AND target_kind=$4 AND target_id=$5 AND rel=$6`,
    [userId, link.sourceKind, link.sourceId, link.targetKind, link.targetId, link.rel ?? 'related'],
  );
};

// (Old AI-correlations cache removed — see migration 005's paper_correlations
// table; it's now unused. The Similar Papers panel computes TF-IDF
// similarity client-side. The table is kept around to avoid a destructive
// migration; safe to DROP TABLE paper_correlations when convenient.)

// ----- magazine issues -----

db.listMagazineIssues = async function (userId, limit = 30) {
  const { rows } = await pool.query(
    `SELECT id, week_start, week_end, edition_number, title, subtitle,
            sources, ai_provider, created_at,
            jsonb_object_keys(content) AS section_key
     FROM magazine_issues
     WHERE user_id=$1
     ORDER BY week_start DESC, created_at DESC
     LIMIT $2`,
    [userId, limit],
  );
  // The jsonb_object_keys expansion creates one row per top-level key;
  // collapse back to one entry per issue with the section list.
  const byId = new Map();
  for (const r of rows) {
    let entry = byId.get(r.id);
    if (!entry) {
      entry = {
        id:            r.id,
        weekStart:     new Date(r.week_start).toISOString().slice(0, 10),
        weekEnd:       new Date(r.week_end).toISOString().slice(0, 10),
        editionNumber: r.edition_number,
        title:         r.title,
        subtitle:      r.subtitle ?? '',
        sources:       r.sources ?? [],
        aiProvider:    r.ai_provider ?? null,
        createdAt:     new Date(r.created_at).getTime(),
        sectionKeys:   [],
      };
      byId.set(r.id, entry);
    }
    if (r.section_key) entry.sectionKeys.push(r.section_key);
  }
  return [...byId.values()];
};

db.getMagazineIssue = async function (userId, id) {
  const { rows } = await pool.query(
    `SELECT * FROM magazine_issues WHERE user_id=$1 AND id=$2`,
    [userId, id],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    id:            r.id,
    weekStart:     new Date(r.week_start).toISOString().slice(0, 10),
    weekEnd:       new Date(r.week_end).toISOString().slice(0, 10),
    editionNumber: r.edition_number,
    title:         r.title,
    subtitle:      r.subtitle ?? '',
    content:       r.content,
    sources:       r.sources ?? [],
    aiProvider:    r.ai_provider ?? null,
    createdAt:     new Date(r.created_at).getTime(),
  };
};

db.nextMagazineEdition = async function (userId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(MAX(edition_number), 0) + 1 AS n
     FROM magazine_issues WHERE user_id=$1`,
    [userId],
  );
  return rows[0]?.n ?? 1;
};

db.insertMagazineIssue = async function (userId, issue) {
  // Upsert: re-saving an existing issue (e.g. attaching/regenerating an
  // editorial via PUT /api/db/magazine/:id) must update in place rather
  // than collide on the primary key. The conflict target matches the
  // table's composite primary key (user_id, id) exactly.
  await pool.query(
    `INSERT INTO magazine_issues
       (id, user_id, week_start, week_end, edition_number, title, subtitle,
        content, sources, ai_provider)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
     ON CONFLICT (user_id, id) DO UPDATE SET
       week_start     = EXCLUDED.week_start,
       week_end       = EXCLUDED.week_end,
       edition_number = EXCLUDED.edition_number,
       title          = EXCLUDED.title,
       subtitle       = EXCLUDED.subtitle,
       content        = EXCLUDED.content,
       sources        = EXCLUDED.sources,
       ai_provider    = EXCLUDED.ai_provider`,
    [
      issue.id, userId, issue.weekStart, issue.weekEnd, issue.editionNumber,
      issue.title, issue.subtitle ?? '', JSON.stringify(issue.content),
      issue.sources ?? [], issue.aiProvider ?? null,
    ],
  );
};

db.deleteMagazineIssue = async function (userId, id) {
  await pool.query(`DELETE FROM magazine_issues WHERE user_id=$1 AND id=$2`, [userId, id]);
};

// ----- user preferences (Magazine auto-gen) -----

db.getUserMagazinePrefs = async function (userId) {
  const { rows } = await pool.query(
    `SELECT email, magazine_auto, magazine_day_of_week, magazine_hour,
            magazine_sources, magazine_last_auto_run
     FROM users WHERE id=$1`,
    [userId],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    email:        r.email,
    auto:         r.magazine_auto,
    dayOfWeek:    r.magazine_day_of_week,
    hour:         r.magazine_hour,
    sources:      r.magazine_sources ?? [],
    lastAutoRun:  r.magazine_last_auto_run ? new Date(r.magazine_last_auto_run).getTime() : null,
  };
};

db.setUserMagazinePrefs = async function (userId, prefs) {
  await pool.query(
    `UPDATE users SET
       magazine_auto         = COALESCE($2, magazine_auto),
       magazine_day_of_week  = COALESCE($3, magazine_day_of_week),
       magazine_hour         = COALESCE($4, magazine_hour),
       magazine_sources      = COALESCE($5, magazine_sources)
     WHERE id=$1`,
    [userId, prefs.auto ?? null, prefs.dayOfWeek ?? null, prefs.hour ?? null, prefs.sources ?? null],
  );
};

db.markMagazineAutoRun = async function (userId, ts = new Date()) {
  await pool.query(
    `UPDATE users SET magazine_last_auto_run=$2 WHERE id=$1`,
    [userId, ts],
  );
};

// Users due for an auto-generated issue: opted in, on the right day-of-week,
// and either never run or run >6 days ago.
db.dueMagazineUsers = async function () {
  const { rows } = await pool.query(
    `SELECT id, email, magazine_day_of_week, magazine_hour, magazine_sources,
            magazine_last_auto_run
     FROM users
     WHERE magazine_auto IS TRUE
       AND EXTRACT(ISODOW FROM now() AT TIME ZONE 'UTC') = magazine_day_of_week
       AND EXTRACT(HOUR  FROM now() AT TIME ZONE 'UTC') >= magazine_hour
       AND (magazine_last_auto_run IS NULL
            OR magazine_last_auto_run < now() - interval '6 days')`,
  );
  return rows.map(r => ({
    id:           r.id,
    email:        r.email,
    dayOfWeek:    r.magazine_day_of_week,
    hour:         r.magazine_hour,
    sources:      r.magazine_sources ?? [],
    lastAutoRun:  r.magazine_last_auto_run ? new Date(r.magazine_last_auto_run).getTime() : null,
  }));
};

// Recently-arrived papers (by digest_date) for the magazine's inbox digest.
// `limit` caps the rows returned (the magazine only renders ~6 papers and
// the AI editorial only sees the top 8) so we don't ship megabytes of
// abstracts the client will throw away. Total count is returned separately
// so the magazine header can show "X this week".
db.papersForWeek = async function (userId, weekStartIso, weekEndIso, limit = 200) {
  const cap = Math.min(Math.max(parseInt(String(limit), 10) || 200, 1), 500);
  const [rowsRes, countRes] = await Promise.all([
    pool.query(
      `SELECT id, arxiv_id, title, authors, author_list, categories,
              abstract, comments, url, pdf_url, size, date, email_id,
              digest_subject, digest_date, source
       FROM papers
       WHERE user_id=$1
         AND digest_date >= $2::date
         AND digest_date <  ($3::date + interval '1 day')
       ORDER BY digest_date DESC
       LIMIT $4`,
      [userId, weekStartIso, weekEndIso, cap],
    ),
    pool.query(
      `SELECT COUNT(*)::int AS n FROM papers
       WHERE user_id=$1
         AND digest_date >= $2::date
         AND digest_date <  ($3::date + interval '1 day')`,
      [userId, weekStartIso, weekEndIso],
    ),
  ]);
  const papers = rowsRes.rows.map(r => ({
    id:            r.id,
    arxivId:       r.arxiv_id,
    title:         r.title,
    authors:       r.authors,
    authorList:    r.author_list ?? [],
    categories:    r.categories ?? [],
    abstract:      r.abstract ?? '',
    comments:      r.comments ?? '',
    url:           r.url ?? '',
    pdfUrl:        r.pdf_url ?? '',
    size:          r.size ?? '',
    date:          r.date ?? '',
    emailId:       r.email_id ?? '',
    digestSubject: r.digest_subject ?? '',
    digestDate:    new Date(r.digest_date).toISOString(),
    source:        r.source ?? 'email',
  }));
  return { papers, total: countRes.rows[0]?.n ?? papers.length };
};

// ----- global search -----
//
// Cross-table search using ILIKE on a few high-signal fields per kind.
// We don't yet have a real text-search index — switching to tsvector
// is a clean follow-up if performance becomes a concern, but for the
// sizes we're dealing with (one user's library) ILIKE is plenty fast.
db.globalSearch = async function (userId, query, limit = 40) {
  const q = `%${query.toLowerCase()}%`;
  const { rows } = await pool.query(
    `
    WITH found AS (
      SELECT 'paper'::text       AS kind,
             id::text             AS id,
             title                AS title,
             COALESCE(abstract, '') AS snippet,
             arxiv_id             AS sub,
             EXTRACT(EPOCH FROM digest_date)*1000 AS ts
      FROM papers
      WHERE user_id = $1
        AND (lower(title) LIKE $2 OR lower(abstract) LIKE $2 OR lower(authors) LIKE $2 OR arxiv_id LIKE $2
             OR (full_text IS NOT NULL AND lower(full_text) LIKE $2))

      UNION ALL

      SELECT 'book',  id::text, title,
             COALESCE(notes, abstract, ''),
             COALESCE(array_to_string(authors, ', '), ''),
             EXTRACT(EPOCH FROM updated_at)*1000
      FROM books
      WHERE user_id = $1
        AND (lower(title) LIKE $2 OR lower(coalesce(notes,'')) LIKE $2 OR lower(coalesce(abstract,'')) LIKE $2 OR lower(array_to_string(authors, ' ')) LIKE $2)

      UNION ALL

      SELECT 'document', id::text, title, content,
             status,
             EXTRACT(EPOCH FROM updated_at)*1000
      FROM documents
      WHERE user_id = $1
        AND (lower(title) LIKE $2 OR lower(content) LIKE $2)

      UNION ALL

      SELECT 'collection', id::text, name, description,
             kind::text,
             EXTRACT(EPOCH FROM updated_at)*1000
      FROM collections
      WHERE user_id = $1
        AND (lower(name) LIKE $2 OR lower(coalesce(description,'')) LIKE $2 OR lower(array_to_string(tags, ' ')) LIKE $2)

      UNION ALL

      SELECT 'magazine', id::text, title,
             COALESCE(subtitle, ''),
             week_start::text,
             EXTRACT(EPOCH FROM created_at)*1000
      FROM magazine_issues
      WHERE user_id = $1
        AND (lower(title) LIKE $2 OR lower(coalesce(subtitle,'')) LIKE $2 OR content::text ILIKE $2)
    )
    SELECT * FROM found ORDER BY ts DESC NULLS LAST LIMIT $3
    `,
    [userId, q, limit],
  );
  return rows.map(r => ({
    kind:    r.kind,
    id:      r.id,
    title:   r.title,
    snippet: (r.snippet ?? '').slice(0, 200),
    sub:     r.sub ?? '',
    ts:      r.ts ? Number(r.ts) : null,
  }));
};


function rowToBook(r) {
  return {
    id:               r.id,
    title:            r.title,
    authors:          r.authors ?? [],
    isbn:             r.isbn,
    year:             r.year,
    publisher:        r.publisher,
    coverUrl:         r.cover_url,
    abstract:         r.abstract ?? '',
    notes:            r.notes ?? '',
    sourceUrl:        r.source_url,
    tags:             r.tags ?? [],
    filePath:         r.file_path ?? null,
    fileSize:         r.file_size ? Number(r.file_size) : null,
    mimeType:         r.mime_type ?? null,
    originalFilename: r.original_filename ?? null,
    uploadedAt:       r.uploaded_at ? new Date(r.uploaded_at).getTime() : null,
    createdAt:        new Date(r.created_at).getTime(),
    updatedAt:        new Date(r.updated_at).getTime(),
  };
}

function rowToDocument(r) {
  return {
    id:         r.id,
    title:      r.title,
    content:    r.content ?? '',
    paperRefs:  r.paper_refs ?? [],
    bookRefs:   r.book_refs ?? [],
    tags:       r.tags ?? [],
    status:     r.status,
    wordCount:  r.word_count ?? 0,
    createdAt:  new Date(r.created_at).getTime(),
    updatedAt:  new Date(r.updated_at).getTime(),
  };
}

// ----- row → typed object mappers -----

// Per-row upsert fallback for upsertPapers: tolerant of a single bad row and
// of (user_id, arxiv_id) collisions (a different id pointing at an arxiv id we
// already store), which the fast multi-row path can't resolve via ON CONFLICT.
async function upsertPapersPerRow(client, userId, papers) {
  let inserted = 0;
  let skipped  = 0;
  for (const p of papers) {
    const params = [
      p.id, userId, p.arxivId, p.title ?? '', p.authors ?? '', p.authorList ?? [], p.categories ?? [],
      p.abstract ?? '', p.comments ?? '', p.url ?? '', p.pdfUrl ?? '', p.size ?? '', p.date ?? '', p.emailId ?? '',
      p.digestSubject ?? '', p.digestDate ?? new Date().toISOString(), p.source ?? 'email',
    ];
    try {
      await client.query(
        `INSERT INTO papers (
           id, user_id, arxiv_id, title, authors, author_list, categories,
           abstract, comments, url, pdf_url, size, date, email_id,
           digest_subject, digest_date, source
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (user_id, id) DO UPDATE SET
           arxiv_id=$3, title=$4, authors=$5, author_list=$6, categories=$7,
           abstract=$8, comments=$9, url=$10, pdf_url=$11, size=$12, date=$13,
           email_id=$14, digest_subject=$15, digest_date=$16, source=$17`,
        params,
      );
      inserted++;
    } catch (e) {
      if (e.code === '23505' && /arxiv_id/.test(e.constraint ?? '')) {
        await client.query(
          `UPDATE papers SET
             title=$3, authors=$4, author_list=$5, categories=$6,
             abstract=COALESCE(NULLIF($7, ''), abstract),
             comments=$8, url=$9, pdf_url=$10, size=$11, date=$12,
             email_id=$13, digest_subject=$14, digest_date=$15, source=$16
           WHERE user_id=$1 AND arxiv_id=$2`,
          [
            userId, p.arxivId, p.title ?? '', p.authors ?? '', p.authorList ?? [], p.categories ?? [],
            p.abstract ?? '', p.comments ?? '', p.url ?? '', p.pdfUrl ?? '', p.size ?? '', p.date ?? '', p.emailId ?? '',
            p.digestSubject ?? '', p.digestDate ?? new Date().toISOString(), p.source ?? 'email',
          ],
        );
        skipped++;
        continue;
      }
      console.warn(`[db] paper ${p.id} (arxiv:${p.arxivId}) skipped: ${e.message}`);
      skipped++;
    }
  }
  return { inserted, skipped };
}

function rowToIngestJob(r) {
  return {
    id: r.id,
    userId: r.user_id,
    sourceId: r.source_id,
    config: r.config ?? {},
    status: r.status,
    sliceIndex: Number(r.slice_index ?? 0),
    pageStart: Number(r.page_start ?? 0),
    totalSlices: Number(r.total_slices ?? 0),
    currentSlice: r.current_slice ?? '',
    papersFound: Number(r.papers_found ?? 0),
    papersAdded: Number(r.papers_added ?? 0),
    papersSkipped: Number(r.papers_skipped ?? 0),
    error: r.error ?? null,
    errorDetails: r.error_details ?? null,
    createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
    completedAt: r.completed_at ? new Date(r.completed_at).getTime() : null,
  };
}

function rowToPaper(r) {
  return {
    id:            r.id,
    arxivId:       r.arxiv_id,
    title:         r.title,
    authors:       r.authors,
    authorList:    r.author_list ?? [],
    categories:    r.categories ?? [],
    abstract:      r.abstract ?? '',
    comments:      r.comments ?? '',
    url:           r.url ?? '',
    pdfUrl:        r.pdf_url ?? '',
    size:          r.size ?? '',
    date:          r.date ?? '',
    emailId:       r.email_id ?? '',
    digestSubject: r.digest_subject ?? '',
    digestDate:    r.digest_date,
    source:        r.source ?? 'email',
    // Locally-uploaded / cached PDF (null for a paper with no document yet)
    filePath:         r.file_path ?? null,
    fileSize:         r.file_size != null ? Number(r.file_size) : null,
    mimeType:         r.mime_type ?? null,
    originalFilename: r.original_filename ?? null,
    uploadedAt:       r.uploaded_at ? new Date(r.uploaded_at).getTime() : null,
    // Extracted full text lives in the DB, but only as a flag in list payloads
    hasFullText:      !!r.has_full_text,
    fullTextChars:    Number(r.full_text_chars ?? 0),
    // Company or lab from the PDF's affiliations (null = unknown / not read yet)
    organization:     r.organization ?? null,
    thumbnailChecked: !!r.thumbnail_checked,
    thumbnailAvailable: !!r.thumbnail_has_image,
    relevance: r.relevance_score == null ? undefined : {
      score: Number(r.relevance_score),
      source: r.relevance_source === 'author' ? 'author'
        : r.relevance_source === 'interest' ? 'interest'
        : 'tracker',
      trackerName: r.relevance_source === 'tracker' ? (r.relevance_label ?? undefined) : undefined,
      authorName:  r.relevance_source === 'author' ? (r.relevance_label ?? undefined) : undefined,
      rationale:   r.relevance_rationale ?? '',
    },
  };
}

function rowToTracker(r) {
  return {
    id:            r.id,
    name:          r.name,
    description:   r.description ?? '',
    keywords:      r.keywords ?? [],
    seedArxivIds:  r.seed_arxiv_ids ?? [],
    enabled:       r.enabled,
    color:         r.color,
    minScore:      r.min_score,
    autoScoreMode: r.auto_score_mode ?? 'manual',
    createdAt:     new Date(r.created_at).getTime(),
    updatedAt:     new Date(r.updated_at).getTime(),
  };
}
