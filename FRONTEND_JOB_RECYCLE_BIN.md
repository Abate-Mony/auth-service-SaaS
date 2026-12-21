# Job recycle bin

Only company owners and admins can delete, list deleted jobs or restore them.
Hide these controls for all other roles, including managers. The server verifies
the signed-in user's current membership. No actor fields are accepted from the UI.

| Method | URL | Response |
| --- | --- | --- |
| DELETE | `/api/v1/jobs/:id` | `success`, `message` |
| GET | `/api/v1/jobs/deleted?page=1&limit=25` | `success`, `jobs`, `totalJobs`, `currentPage`, `totalPages` |
| PATCH | `/api/v1/jobs/:id/restore` | `success`, `job`, `restoredAssignments` (count) |

Show jobs newest deletion first. Render `deletedBy.name` directly. The snapshot
also contains `deletedBy.user` (user ID). Use the job's own `_id` for restore.
For older records, display "Unknown" for missing actor or deletion time.
Older jobs without assignment markers restore without workers. Review staffing
before relying on these shifts. Restoring preserves the previous job status.

Refresh active jobs, the calendar and the bin after either mutation. A 403
means access is denied. A 404 can mean another administrator already completed
the action. Refresh the list. Show the server's message for clock-in, plan
limit or scheduling conflicts. There is no permanent delete endpoint.
