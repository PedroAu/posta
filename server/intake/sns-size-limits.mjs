// SNS limits published content separately from the JSON notification wrapper.
// HTTP permits extra space for JSON escaping and metadata. SQS imposes its own
// 1 MiB limit; these bounds do not prove an arbitrary notification fits a DLQ.
export const SNS_MESSAGE_BYTES = 262144;
export const SNS_HTTP_ENVELOPE_BYTES = 2 * 1024 * 1024;
export const SNS_SQS_ENVELOPE_BYTES = 1024 * 1024;
