// Synthetic drill only. Caller supplies an independently recorded publication
// digest and the envelope read from that same isolated test queue. This helper
// does not read or delete SQS messages and never authorizes production use.
import { createHash } from 'node:crypto';
import { notificationEvidence } from '../server/intake/coordinator-core.mjs';
import { createSnsVerifier } from '../server/ses-events.mjs';

export async function reconcileSyntheticEnvelope({ topic, envelope, publication, fetchCertificate }) {
  const unavailable = () => ({ status: 'inconclusive', signatureVerified: false, deletePermitted: false });
  try {
    if (process.env.NODE_ENV === 'production' || typeof topic !== 'string' || !/^arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-[a-z0-9]{8,24}-[A-Za-z0-9-]+$/.test(topic) || !publication || typeof publication !== 'object' || Array.isArray(publication) || Object.keys(publication).sort().join(',') !== 'marker_sha256,message_id_sha256' || !/^[a-f0-9]{64}$/.test(publication.marker_sha256) || !/^[a-f0-9]{64}$/.test(publication.message_id_sha256)) return unavailable();
    const { copy } = notificationEvidence(envelope);
    if (copy.TopicArn !== topic || !/^POSTA_SYNTHETIC_DLQ_DRILL_[a-f0-9]{32}$/.test(copy.Message) || !/^[A-Za-z0-9-]{1,128}$/.test(copy.MessageId)) return unavailable();
    const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
    if (digest(copy.Message) !== publication.marker_sha256 || digest(copy.MessageId) !== publication.message_id_sha256) return unavailable();
    const verify = createSnsVerifier({ topicArn: topic, region: 'us-east-2', ...(fetchCertificate === undefined ? {} : { fetchCertificate }) });
    if (await verify(copy) !== undefined) return unavailable();
    return { status: 'verified', signatureVerified: true, deletePermitted: false };
  } catch {
    return unavailable();
  }
}
