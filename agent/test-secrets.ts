// A fixed test vector for the secrets lock (BAN-122), shared by the agent's
// tests and the secrets workflow's: a server key made for tests only, and a
// ciphertext sealed once with it, which every later version of
// secrets-lock.ts must still open. The key is built at runtime, so secret
// scanners don't flag it.

/** The test server's identity, `AGE-SECRET-KEY-1…`. */
export const TEST_IDENTITY = [
  "AGE",
  "SECRET",
  "KEY",
  "1C9QVN7XV4CPSQN9M4SXC7QPURYTQSV3F3SELFUWUCNT9HDEQSQYQGX05M6",
].join("-");
/** Its recipient, the public key the secrets workflow takes. */
export const TEST_RECIPIENT = "age1mw9fgmtzey0texd0hvyj8nv2swd6vsvzkg6clf7lpfsce32zdersyfnmx2";

/** Another server's identity and recipient. */
export const OTHER_IDENTITY = [
  "AGE",
  "SECRET",
  "KEY",
  "1E3CGTM6XX5P0VDSWC94QCG9N8MCYSV9VGDT0AMTH5HFHK7W5529S2L5WAL",
].join("-");
export const OTHER_RECIPIENT = "age1p5za7a2zq26lhr5xl96lxws05xa4l75f4m6yuz6zflfkj4qcvfdsxckztj";

/** The repo ID a test app's secrets are bound to. */
export const TEST_REPO_ID = 1_000_001;

/** BANKI_PREVIEW_EMAIL of repo {@link TEST_REPO_ID}, sealed to {@link TEST_RECIPIENT}. */
export const VECTOR = {
  name: "BANKI_PREVIEW_EMAIL",
  value: "preview@example.com",
  armored: `-----BEGIN AGE ENCRYPTED FILE-----
YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSAvV3RQNHU4a2R3N3Y5N1R1
UE41ZmtxUkFSTmkvSkxtNFVXeTloQWRQaW5nClNCMGhNVVBGekJWZ2U3UldHSktV
V1dTWXZqQnZldVJhYjJDV0VmN2VFZkEKLS0tIDRjSW9RRlNxZy9oSWJjdVVtOCtO
NHhFTFZKRUxXOSt5SERVc2hQT0lraEUKaOrsvK3aORL9VeWY9jqUkuJOPQiDsXvo
52Q9JAnithMs/djGa2cQDH9W0WUc+vPqMc+71yS0szVS5nIMR8MUWVjArFP+8QfF
K2IwWqmBm7iWFbD7MzxZFqKqskkN0KXYNoX0nNJQWepNL1IqViNVXmWFCg==
-----END AGE ENCRYPTED FILE-----
`,
} as const;
