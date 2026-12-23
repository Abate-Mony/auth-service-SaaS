// Groups a client's/site's previous jobs into "the kinds of job you do here"
// for the New Job form's "You've done a job here before" card.
// Pure — the controller loads the jobs, this decides what to offer.

export interface PastJobLike {
  _id: unknown;
  title: string;
  date: Date;
}

export interface PastJobGroup<J extends PastJobLike> {
  /** The most recent job of this kind — its details are what get reused. */
  latest: J;
  /** How many jobs of this kind (same name) there have been. */
  count: number;
}

/** Same job if the name matches, ignoring case, spacing and punctuation. */
export const jobKindKey = (title: string) =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Most frequent kinds first (a weekly clean beats a one-off deep clean),
 * ties broken by most recent. A recurring schedule's occurrences all share
 * one name, so they count as one kind.
 */
export function groupPastJobs<J extends PastJobLike>(jobs: J[], limit = 3): PastJobGroup<J>[] {
  const groups = new Map<string, PastJobGroup<J>>();
  for (const job of jobs) {
    const key = jobKindKey(job.title);
    if (!key) continue;
    const g = groups.get(key);
    if (!g) groups.set(key, { latest: job, count: 1 });
    else {
      g.count++;
      if (new Date(job.date).getTime() > new Date(g.latest.date).getTime()) g.latest = job;
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count || new Date(b.latest.date).getTime() - new Date(a.latest.date).getTime())
    .slice(0, limit);
}
