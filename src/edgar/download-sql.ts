export const FILING_DOWNLOAD_SCHEMA = `
  CREATE TABLE IF NOT EXISTS filing_downloads (
    job_id TEXT NOT NULL,
    day TEXT NOT NULL,
    accession TEXT NOT NULL,
    error TEXT,
    purchases INTEGER NOT NULL,
    PRIMARY KEY (job_id, day, accession)
  );
`;

export const LIST_FILING_DOWNLOADS = `
  SELECT accession, error, purchases FROM filing_downloads WHERE job_id = ? AND day = ?
`;

export const RECORD_FILING_DOWNLOAD = `
  INSERT INTO filing_downloads (job_id, day, accession, error, purchases)
  VALUES (?, ?, ?, ?, 0)
  ON CONFLICT (job_id, day, accession) DO UPDATE
    SET error = excluded.error
  WHERE filing_downloads.error IS NOT NULL
`;

export const UPDATE_FILING_PURCHASES = `
  UPDATE filing_downloads SET purchases = ? WHERE job_id = ? AND day = ? AND accession = ?
`;
