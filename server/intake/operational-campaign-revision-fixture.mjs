// The operation type exists only in the offline fixture protocol. The host
// supervisor, Lambda authority and public APIs cannot select it.
export const campaignRevisionFixtureKind = 'campaign-revision';
export const campaignRevisionFixtureEnabled = () =>
  process.platform === 'linux' && process.env.NODE_ENV === 'test' &&
  process.env.POSTA_TEST_SLICE === '1' && process.env.AWS_LAMBDA_FUNCTION_NAME === undefined;

// Compiled from exact 0018 plus the isolated additive fixture migration.
export const FIXTURE_REVISION_RECEIPT_SCHEMA_PIN = 'f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084';
