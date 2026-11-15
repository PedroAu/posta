// A job tag is only a consistency check after provider-id and recipient
// correlation. It is not evidence of an individual attempt or acceptance.
export function consistentSesJobTag(tags, jobs) {
  if (tags === undefined || !Object.hasOwn(tags, 'posta_job')) return true;
  const values = tags.posta_job;
  return Array.isArray(values) && values.length === 1 && typeof values[0] === 'string' &&
    values[0].length > 0 && jobs.length > 0 && jobs.every(job => job.id === values[0]);
}
