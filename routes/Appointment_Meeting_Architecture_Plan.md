# Appointment Meeting Architecture Implementation Plan

> **Version**: 2.0 (with Improvements)
> **Last Updated**: April 2026

## Improvements Summary (v2.0)

This version includes these refinements:

1. **Controlled Constants (ENUMs)** - Standardized values for all enum fields (meeting_mode, meeting_status, type, status, participant_type)
2. **Idempotency for Queue Jobs** - Prevents duplicate meetings on retries
3. **Clear Calendar Strategy** - Zoom in description/location, Google Meet uses conferenceData
4. **Database Indexes** - Added performance indexes
5. **Audit Trail** - Track who changed what, when (critical for ATS)

---

## Executive Summary

### Current State Analysis

- **Database**: Already has `meeting_mode`, `meeting_provider`, `meeting_status`, `meeting_link` fields
- **MeetingProvisionerService**: Already implements correct meeting_mode logic
- **Gap**: Controller creates Zoom meetings when `type='zoom'` (line 273-326 in appointmentController.js)
- **Missing**: Google Calendar event creation in appointment flow

### Architecture Decision

The flexible architecture is already partially built. The work is primarily:
1. Refactoring the controller to respect `meeting_mode` instead of `type`
2. Adding Google Calendar sync
3. Adding `title` field support

---

## 0. Controlled Constants (ENUMs)

Use these exact values to avoid typo bugs.

### meeting_mode
| Value | Description |
|-------|------------|
| `none` | No meeting will be created |
| `auto_zoom` | Auto-create Zoom meeting |
| `custom_url` | Use user-provided meeting URL |

### meeting_status
| Value | Description |
|-------|------------|
| `not_required` | No meeting needed (meeting_mode = none) |
| `pending` | Meeting creation in progress |
| `created` | Meeting successfully created |
| `failed` | Meeting creation failed (retry available) |

### appointment type (business type)
| Value | Description |
|-------|------------|
| `Interview` | Job interview |
| `Meeting` | General meeting |
| `Phone Call` | Phone call |
| `Follow-up` | Follow-up appointment |
| `Assessment` | Skills assessment |
| `Other` | Other appointment |

### appointment status
| Value | Description |
|-------|------------|
| `scheduled` | Upcoming appointment |
| `live` | Meeting in progress |
| `completed` | Appointment finished |
| `cancelled` | Appointment cancelled |

### participant_type
| Value | Description |
|-------|------------|
| `job_seeker` | Candidate/job seeker |
| `hiring_manager` | Hiring manager |
| `organization` | Organization |
| `internal` | Internal user |

---

## 1. Product Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    APPOINTMENT LAYER                           │
├─────────────────────────────────────────────────────────────────┤
│  Appointment                                                 │
│  ├── Business Fields (Never control integrations)           │
│  │   ├── title: string                                        │
│  │   ├── type: string (Interview|Meeting|Phone Call|...)    │
│  │   ├── date, start_time, duration, timezone                 │
│  │   ├── participant_type, participant_id                │
│  │   └── description                                        │
│  │                                                           │
│  └── Integration Configuration (Independently controls)    │
│      ├── meeting_mode: enum (none|auto_zoom|custom_url)     │
│      ├── meeting_provider: string (zoom|google|team|...)   │
│      ├── meeting_link: string (auto-generated or custom)    │
│      └── meeting_status: enum (not_required|pending|created|failed│failed)
├─────────────────────────────────────────────────────────────────┤
│                    INTEGRATION LAYERS                          │
├─────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐           │
│  │   Zoom     │  │   Google    │  │  Future     │           │
│  │   Service  │  │  Calendar   │  │  Providers  │           │
│  └─────────────┘  └─────────────┘  └─────────────┘           │
└─────────────────────────────────────────────────────────────────┘
```

**Key Principle**: `type` describes *why* → `meeting_mode` controls *how*. They are completely decoupled.

---

## 2. Database Design

### Final Schema

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | SERIAL | Yes | Primary key |
| `title` | VARCHAR(255) | Yes | Appointment title |
| `type` | VARCHAR(50) | Yes | Business type (Interview, Meeting, Phone Call, Follow-up, Assessment, Other) |
| `date` | DATE | Yes | Appointment date |
| `start_time` | TIME | Yes | Start time |
| `duration` | INTEGER | Yes | Duration in minutes |
| `timezone` | VARCHAR(50) | No | IANA timezone (default: UTC) |
| `participant_type` | VARCHAR(50) | Yes | job_seeker/hiring_manager/organization/internal |
| `participant_id` | INTEGER | Yes | Foreign key to participant |
| `job_id` | INTEGER | No | Optional link to job |
| `owner_id` | INTEGER | Yes | Owner (FK to users) |
| `meeting_mode` | VARCHAR(50) | No | **none**/auto_zoom/custom_url |
| `meeting_provider` | VARCHAR(50) | No | Provider name when created (zoom/google/etc) |
| `meeting_status` | VARCHAR(50) | No | not_required/pending/created/failed |
| `meeting_link` | TEXT | No | Meeting join URL |
| `custom_meeting_url` | TEXT | No | User-provided URL when mode=custom_url |
| `zoom_meeting_id` | BIGINT | No | Zoom meeting ID |
| `zoom_join_url` | TEXT | No | Zoom join URL |
| `zoom_password` | VARCHAR(255) | No | Zoom password |
| `calendar_event_id` | VARCHAR(255) | No | Google Calendar event ID |
| `status` | VARCHAR(50) | No | scheduled/live/completed/cancelled |
| `description` | TEXT | No | Description |
| `created_at` | TIMESTAMP | Yes | Creation timestamp |
| `updated_at` | TIMESTAMP | Yes | Update timestamp |

### SQL Migration (Safe Rollout)

```sql
-- Phase 1: Add new columns (non-breaking)
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS title VARCHAR(255);
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS custom_meeting_url TEXT;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS calendar_event_id VARCHAR(255);
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS timezone VARCHAR(50) DEFAULT 'UTC';

-- Phase 2: Backfill legacy data
-- For existing records where type='zoom' but meeting_mode is null:
UPDATE appointments
SET meeting_mode = 'auto_zoom',
    meeting_status = CASE WHEN zoom_meeting_id IS NOT NULL THEN 'created' ELSE 'not_required' END,
    meeting_link = zoom_join_url
WHERE type = 'zoom' AND meeting_mode IS NULL;

-- For existing records where type != 'zoom':
UPDATE appointments
SET meeting_mode = COALESCE(meeting_mode, 'none'),
    meeting_status = COALESCE(meeting_status, 'not_required')
WHERE meeting_mode IS NULL;

-- Phase 3: Set defaults for new records
ALTER TABLE appointments ALTER COLUMN meeting_mode SET DEFAULT 'none';
ALTER TABLE appointments ALTER COLUMN meeting_status SET DEFAULT 'not_required';

-- Phase 4: Add constraints
ALTER TABLE appointments ADD CONSTRAINT chk_meeting_mode
    CHECK (meeting_mode IN ('none', 'auto_zoom', 'custom_url'));
ALTER TABLE appointments ADD CONSTRAINT chk_meeting_status
    CHECK (meeting_status IN ('not_required', 'pending', 'created', 'failed'));
```

---

## 3. Backend Appointment Creation Flow

### Create Appointment Flow

```
┌──────────────────────────────────────────────────────────────┐
│                   CREATE APPOINTMENT FLOW                    │
├──────────────────────────────────────────────────────────────┤
│  1. Validate Request                                        │
│     ├── Required: title, type, date, time, participant         │
│     ├── meeting_mode validation (if custom_url → URL reqd)   │
│     └── timezone validation                                   │
│                         ↓                                   │
│  2. Save Appointment (no meeting created yet)                   │
│     ├── meeting_mode preserved for async processing           │
│     ├── meeting_status = 'pending' if meeting needed          │
│     └── Return appointment ID immediately                   │
│                         ↓                                   │
│  3. Async: Meeting Provisioning (background job)           │
│     ├── meeting_mode='none' → skip                          │
│     ├── meeting_mode='auto_zoom' → create Zoom               │
│     └── meeting_mode='custom_url' → validate & store URL    │
│                         ↓                                   │
│  4. Async: Calendar Sync (background job)                  │
│     ├── Always create calendar event                        │
│     ├── Include meeting link if exists                      │
│     └── Store calendar_event_id                            │
│                         ↓                                   │
│  5. Send Notifications                                      │
│     ├── Email to participant                               │
│     └── In-app notification                                │
│                         ↓                                   │
│  6. Return Response                                        │
└──────────────────────────────────────────────────────────────┘
```

### Key Code Change Required

**appointmentController.js lines 272-326**

**Remove** this logic:
```javascript
// OLD - WRONG - Couples meeting creation to type
if (appointmentData.type === 'zoom') {
    // Create Zoom meeting
    // ...
}
```

**Replace with**:
```javascript
// NEW - CORRECT - Use meeting_mode instead
const meetingMode = appointmentData.meeting_mode || 'none';

// meeting_mode is stored but meeting creation is async
appointmentPayload.meeting_mode = meetingMode;
appointmentPayload.meeting_status = (meetingMode === 'none') ? 'not_required' : 'pending';
```

---

## 4. API Design

### Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/appointments` | List appointments (with filters) |
| `GET` | `/api/appointments/:id` | Get single appointment |
| `POST` | `/api/appointments` | Create appointment |
| `PUT` | `/api/appointments/:id` | Update appointment |
| `DELETE` | `/api/appointments/:id` | Delete appointment |
| `PATCH` | `/api/appointments/:id/retry-meeting` | Retry failed meeting |

### Request Example: POST /api/appointments

```json
{
  "title": "Technical Interview - John Doe",
  "type": "Interview",
  "date": "2026-04-20",
  "start_time": "14:00:00",
  "duration": 60,
  "timezone": "America/New_York",
  "participant_type": "job_seeker",
  "participant_id": 123,
  "job_id": 456,
  "meeting_mode": "auto_zoom",
  "send_invites": true,
  "description": "Technical screening round"
}
```

### Response Example: POST /api/appointments

```json
{
  "success": true,
  "message": "Appointment created successfully",
  "appointment": {
    "id": 789,
    "title": "Technical Interview - John Doe",
    "type": "Interview",
    "meeting_mode": "auto_zoom",
    "meeting_status": "pending",
    "zoom_meeting_id": null,
    "zoom_join_url": null,
    "calendar_event_id": null,
    "created_at": "2026-04-18T10:00:00Z"
  }
}
```

### GET /api/appointments/:id (after async processing)

```json
{
  "success": true,
  "appointment": {
    "id": 789,
    "title": "Technical Interview - John Doe",
    "type": "Interview",
    "meeting_mode": "auto_zoom",
    "meeting_status": "created",
    "meeting_provider": "zoom",
    "meeting_link": "https://zoom.us/j/123456789",
    "zoom_meeting_id": 123456789,
    "zoom_join_url": "https://zoom.us/j/123456789",
    "zoom_password": "abc123",
    "calendar_event_id": "abc123def456",
    "status": "scheduled"
  }
}
```

---

## 5. Frontend Modal UX

### Add Appointment Modal Structure

```
┌────────────────────────────────────────────────────────────────┐
│                    ADD APPOINTMENT                  │
├────────────────────────────────────────────────────────────────┤
│  ┌─ Basic Info ───────────────────────────────────────┐ │
│  │ Title:        [________________________]         │ │
│  │ Type:         [Interview ▼]                     │ │
│  │               ← Interview, Meeting, Phone Call,│ │
│  │                  Follow-up, Assessment, Other  │ │
│  │ Date:         [____________] [Pick Date]       │ │
│  │ Time:         [__:__ ▼]  Duration: [60 ▼] min │ │
│  │ Timezone:     [America/New_York ▼]             │ │
│  │ Attendee:    [Search participant... ] [+ Add]  │ │
│  │ Description: [                             ]  │ │
│  └──────────────────────────────────────────────────┘ │
│                                                     │
│  ┌─ Meeting Configuration ────────────────────────┐ │
│  │ Meeting: [Auto Zoom ▼]                        │ │
│  │           ← None, Auto Zoom, Custom URL         │ │
│  │                                                │ │
│  │ [None] → (no additional field)                 │ │
│  │                                                │ │
│  │ [Auto Zoom] → ℹ A Zoom meeting will be created │ │
│  │              automatically                     │ │
│  │                                                │ │
│  │ [Custom URL] → Meeting Link: [____________]   │ │
│  └──────────────────────────────────────────────────┘ │
│                                                     │
│  [Cancel]                              [Create]      │
└────────────────────────────────────────────────────┘
```

### Recommended Defaults by Type

| Appointment Type | Default meeting_mode | Rationale |
|------------------|-------------------|-----------|
| Interview | auto_zoom | Usually video |
| Meeting | auto_zoom | Usually video |
| Phone Call | none | No meeting needed |
| Follow-up | none | Sometimes phone |
| Assessment | auto_zoom | Usually video |
| Other | none | Unknown purpose |

---

## 6. Validation Rules

| Rule | Type | Message | Condition |
|------|------|---------|-----------|
| title required | required | "Title is required" | !title |
| type valid | enum | "Invalid appointment type" | type not in valid types |
| date required | required | "Date is required" | !date |
| time required | required | "Time is required" | !time |
| end after start | custom | "End time must be after start time" | start >= end |
| duration positive | min | "Duration must be at least 5 minutes" | duration < 5 |
| duration max | max | "Duration cannot exceed 480 minutes" | duration > 480 |
| timezone valid | custom | "Invalid timezone" | invalid IANA timezone |
| meeting_mode valid | enum | "Invalid meeting mode" | meeting_mode not in valid modes |
| custom_url required | required | "Meeting link required when custom URL selected" | meeting_mode=custom_url && !meeting_link |
| url format | pattern | "Invalid URL format" | meeting_link && !valid url pattern |
| url protocol | custom | "URL must be https://" | meeting_link && !https |
| attendee required | required | "At least one attendee required" | !participant_id |
| no duplicate attendee | custom | "Duplicate attendee" | attendee already in list |
| past date allowed? | custom | "Cannot schedule in the past" | date < today && !allow_past |

---

## 7. Google Calendar Integration

### Design Decisions

1. **Calendar events are independent from meeting_mode**
   - Even if `meeting_mode='none'`, calendar event should still be created
   - Meeting link (if exists) should be included in event description/location

2. **Sync Strategy**

| Action | Google Calendar Behavior |
|--------|-------------------------|
| Create appointment | Create calendar event |
| Update time | Update calendar event |
| Update meeting link | Update calendar event description |
| Delete appointment | Delete/cancel calendar event |
| Cancel appointment | Set conferenceData to cancelled |

### Implementation Notes

- Use `calendar.events.insert` with `sendUpdates='all'` for new events
- Use `calendar.events.patch` for updates
- Use `calendar.events.delete` (with `sendUpdates='all'`) for cancellation
- Store `calendar_event_id` in appointment record
- Include meeting link in `conferenceData` if available

### Sample Calendar Event Payload

```javascript
const calendarEvent = {
  summary: appointment.title,
  description: appointment.description,
  start: {
    dateTime: `${appointment.date}T${appointment.start_time}:00`,
    timeZone: appointment.timezone || 'UTC'
  },
  end: {
    dateTime: calculateEndTime(appointment.date, appointment.start_time, appointment.duration),
    timeZone: appointment.timezone || 'UTC'
  },
  attendees: [
    { email: participantEmail }
  ],
  conferenceData: appointment.meeting_link ? {
    createRequest: {
      requestId: `apt-${appointment.id}`,
      conferenceSolutionKey: { type: 'hangoutsMeet' }
    }
  } : undefined
};
```

---

## 8. Zoom Integration

### Current Implementation (Already Correct)

The `MeetingProvisionerService` already implements the correct flow:

```javascript
// meetingProvisionerService.js lines 27-46
async handleAppointmentCreated(appointmentId) {
    const appointment = await this.appointmentModel.getById(appointmentId);

    // Skip if no meeting needed
    if (appointment.meeting_mode === "none") {
        return; // Skip
    }

    // Skip if custom URL (already stored)
    if (appointment.meeting_mode === "custom_url") {
        return; // Skip
    }

    // Provision meeting based on mode
    if (appointment.meeting_mode === "auto_zoom") {
        await this.provisionZoomMeeting(appointment);
    }
}
```

### Required Updates

1. **Update appointment on reschedule**: When time changes, update Zoom meeting
2. **Handle meeting deletion**: When appointment cancelled, delete Zoom meeting

### Retry Strategy

```javascript
// Current retry endpoint already exists
// PATCH /api/appointments/:id/retry-meeting
async retryMeetingProvisioning(appointmentId) {
    const appointment = await this.appointmentModel.getById(appointmentId);

    // Only retry if failed
    if (appointment.meeting_status !== "failed") {
        throw new Error("Can only retry failed meetings");
    }

    // Update status to pending
    await this.appointmentModel.updateMeeting(appointmentId, {
        meeting_status: "pending"
    });

    // Retry provisioning
    if (appointment.meeting_mode === "auto_zoom") {
        await this.provisionZoomMeeting(appointment);
    }
}
```

### Idempotency for Queue Jobs (IMPORTANT)

To prevent duplicate meetings when jobs are retried:

```javascript
// Before creating Zoom meeting, check if already exists
async provisionZoomMeeting(appointment) {
    // Idempotency check: if meeting already created, skip
    if (appointment.zoom_meeting_id && appointment.meeting_status === 'created') {
        console.log(`Skipping - Zoom meeting ${appointment.zoom_meeting_id} already exists`);
        return;
    }

    // If previously failed, check if Zoom meeting exists in Zoom
    // Try to fetch by meeting ID - if exists, update our records
    if (appointment.zoom_meeting_id) {
        try {
            const existingMeeting = await getZoomMeeting(appointment.zoom_meeting_id);
            if (existingMeeting) {
                // Meeting exists in Zoom, recover our records
                await this.appointmentModel.updateMeeting(appointment.id, {
                    meeting_status: 'created',
                    meeting_error: null
                });
                return;
            }
        } catch (e) {
            // Meeting doesn't exist, proceed to create
        }
    }

    // Proceed to create new meeting
    // ...
}
```

**Same logic for Calendar:**
```javascript
async syncCalendarEvent(appointment) {
    // Idempotency check: if calendar_event_id exists, update instead of create
    if (appointment.calendar_event_id) {
        await updateCalendarEvent(appointment.calendar_event_id, appointment);
        return;
    }

    // Create new calendar event
    const event = await createCalendarEvent(appointment);
    await appointmentModel.update(appointment.id, { calendar_event_id: event.id });
}
```

### Token Refresh

- Zoom access tokens should be refreshed before expiration
- Implement token refresh in zoomService
- Handle 401 responses with retry after refresh

### Rate Limits

- Zoom API rate limit: 100 requests/second
- Implement request queuing for bulk operations
- Add exponential backoff for 429 responses

---

## 9. Error Handling Strategy

### Error Scenarios

| Scenario | User-Facing Behavior | Logging |
|----------|---------------------|---------|
| Zoom API failure | Appointment created, meeting status = "failed" | Log full error |
| Google API failure | Appointment created, calendar_event_id = null | Log full error |
| Partial success | Return success with warning in response | Log all issues |
| Invalid custom URL | Reject with 400 error | Log validation error |
| Duplicate booking | Reject with 409 conflict | Log booking conflict |
| Network timeout | Retry up to 3 times, then fail | Log timeout |

### Error Response Format

```json
{
  "success": false,
  "message": "Failed to create meeting",
  "error": "Zoom API error message",
  "appointment": {
    "id": 789,
    "meeting_status": "failed"
  }
}
```

### Partial Success Handling

```json
{
  "success": true,
  "message": "Appointment created successfully",
  "warnings": [
    "Failed to create Zoom meeting. You can retry from the appointment details.",
    "Calendar invite failed to send to one attendee."
  ],
  "appointment": {
    "id": 789,
    "meeting_status": "failed"
  }
}
```

---

## 10. Event-Driven / Queue Architecture

### Recommended Approach

**Use async queue for meeting and calendar operations**

```javascript
// Create queue jobs
const meetingQueue = new Queue('meeting-provisioning');
const calendarQueue = new Queue('calendar-sync');
const notificationQueue = new Queue('notification');
```

### Queue Jobs

| Job | Type | Description |
|-----|------|-------------|
| `CreateZoomMeetingJob` | Async | Creates Zoom meeting for auto_zoom mode |
| `SyncCalendarJob` | Async | Creates/updates calendar event |
| `SendInviteEmailJob` | Async | Sends email notifications |

### Benefits

1. **Non-blocking**: Appointment creation returns immediately
2. **Retryability**: Failed jobs can be retried
3. **Scalability**: Queue jobs can be processed by workers
4. **Reliability**: Jobs persisted until successful

### Implementation Example (using Bull)

```javascript
// Create appointment controller
app.post('/appointments', async (req, res) => {
    // 1. Validate and save appointment
    const appointment = await appointmentModel.create(payload);

    // 2. Queue async jobs (non-blocking)
    await meetingQueue.add('create-meeting', { appointmentId: appointment.id });
    await calendarQueue.add('sync-calendar', { appointmentId: appointment.id });
    await notificationQueue.add('send-invite', { appointmentId: appointment.id });

    // 3. Return immediately
    res.status(201).json({ success: true, appointment });
});
```

---

## 11. Notifications

### Notification Events

| Event | Recruiter | Candidate | Internal |
|-------|-----------|-----------|----------|
| Created | ✓ | ✓ | ✓ |
| Updated | ✓ | If time changed | - |
| Rescheduled | ✓ | ✓ | - |
| Cancelled | ✓ | ✓ | ✓ |
| Meeting failed | ✓ | - | - |

### Notification Types

1. **Email notifications** (existing)
2. **In-app notifications** (new)
3. **Push notifications** (future)

### Email Templates

- Appointment created (existing)
- Appointment reminder (future)
- Meeting link available (new)
- Appointment cancelled (new)
- Appointment rescheduled (new)

---

## 12. Security

### Security Measures

1. **URL Sanitization**
   - Validate URL format
   - Allow only https protocol
   - Sanitize URL before storing

2. **OAuth Token Storage**
   - Store encrypted tokens
   - Use environment variables for secrets
   - Implement token rotation

3. **Permission Checks**
   - Verify owner_id matches authenticated user
   - Check role-based access
   - Validate participant access

4. **Audit Logs**

```javascript
// Log all appointment operations
logger.info('Appointment created', {
    appointmentId: appointment.id,
    ownerId: user.id,
    action: 'create',
    timestamp: new Date()
});
```

5. **Sensitive Data Protection**
   - Don't expose Zoom passwords in API responses
   - Mask sensitive fields in logs
   - Use HTTPS for all API calls

### Role-Based Access

| Role | Create | Read | Update | Delete | Retry Meeting |
|------|--------|------|--------|--------|---------------|
| admin | ✓ | ✓ | ✓ | ✓ | ✓ |
| owner | Own only | Own only | Own only | Own only | Own only |
| recruiter | ✓ | ✓ | ✓ | ✓ | Own only |
| candidate | - | Own only | Own only | - | - |

---

## 13. Testing Plan

### Unit Tests

```javascript
describe('Appointment Model', () => {
    it('should create appointment with meeting_mode', async () => {
        const appointment = await Appointment.create({
            title: 'Test',
            type: 'Interview',
            meeting_mode: 'auto_zoom',
            // ...
        });
        expect(appointment.meeting_mode).toBe('auto_zoom');
    });

    it('should default meeting_mode to none', async () => {
        const appointment = await Appointment.create({
            title: 'Test',
            type: 'Phone Call'
            // no meeting_mode
        });
        expect(appointment.meeting_mode).toBe('none');
    });
});
```

### Integration Tests

```javascript
describe('Appointment API', () => {
    it('should create appointment with auto_zoom', async () => {
        const res = await request(app)
            .post('/api/appointments')
            .send({
                title: 'Test Interview',
                type: 'Interview',
                meeting_mode: 'auto_zoom',
                // ...
            });

        expect(res.status).toBe(201);
        expect(res.body.appointment.meeting_status).toBe('pending');
    });
});
```

### Edge Cases

| Test Case | Expected Behavior |
|-----------|------------------|
| meeting_mode='custom_url' without URL | 400 validation error |
| meeting_mode='auto_zoom' with Zoom API down | appointment created, meeting_status='failed' |
| Update from auto_zoom to none | delete Zoom meeting |
| Update from none to auto_zoom | create Zoom meeting |
| Double booking same time | Allow (different clients) |
| Past date not allowed | 400 validation error |

---

## 14. Future-Proof Extensibility

### Extending to New Providers

The `meeting_mode` enum can be extended to support additional providers:

| meeting_mode | meeting_provider | Description |
|--------------|-----------------|--------------|
| auto_zoom | zoom | Auto-created Zoom meeting |
| auto_meet | google | Auto-created Google Meet |
| auto_teams | microsoft | Auto-created Teams meeting |
| custom_url | custom | User-provided URL |

### Metadata Design

Add a flexible `meeting_metadata` JSON field:

```sql
ALTER TABLE appointments ADD COLUMN meeting_metadata JSONB;
```

```json
{
  "provider": "zoom",
  "zoom": {
    "meeting_id": "123456789",
    "password": "abc123",
    "join_url": "https://zoom.us/j/123456789"
  },
  "google": {
    "meeting_id": "abc123def456",
    "meet_link": "https://meet.google.com/abc-defg-hij"
  }
}
```

### Adding New Providers

```javascript
const meetingProviders = {
    zoom: ZoomService,
    google: GoogleMeetService,
    microsoft: TeamsService,
    webex: WebexService
};

async function createMeeting(appointment) {
    if (appointment.meeting_mode === 'none') return;
    if (appointment.meeting_mode === 'custom_url') return;

    const providerClass = meetingProviders[appointment.meeting_mode.replace('auto_', '')];
    if (providerClass) {
        const meeting = await providerClass.create(appointment);
        // Store meeting details
    }
}
```

---

## 15. Migration Checklist

### Phase 1: Database Changes

- [ ] Add `title` column
- [ ] Add `custom_meeting_url` column
- [ ] Add `calendar_event_id` column
- [ ] Add `timezone` column
- [ ] Run backfill migration

### Phase 2: Backend Changes

- [ ] Remove `type === 'zoom'` meeting creation logic
- [ ] Add `meeting_mode` based meeting creation
- [ ] Add Google Calendar sync functionality
- [ ] Update validation rules
- [ ] Add async queue processing

### Phase 3: Frontend Changes

- [ ] Add meeting_mode selector to modal
- [ ] Add title field to modal
- [ ] Implement conditional URL input
- [ ] Add meeting status indicators
- [ ] Add retry button for failed meetings

### Phase 4: Testing

- [ ] Unit tests for new logic
- [ ] Integration tests for API
- [ ] Manual testing
- [ ] Load testing

### Phase 5: Deployment

- [ ] Deploy database migration
- [ ] Deploy backend changes
- [ ] Deploy frontend changes
- [ ] Monitor for issues

---

## Appendix A: Breaking Changes

1. **Frontend** must now send `meeting_mode` field
2. If `type` was previously used for meeting creation, this will now fail
3. API responses will include new `meeting_status` field

---

## Appendix B: Rollback Plan

1. Revert backend to previous version
2. Run migration to restore `type` logic (if needed)
3. Frontend can continue working with defaults

---

## Appendix C: Database Indexes

Add these indexes for query performance:

```sql
-- Primary lookup indexes
CREATE INDEX idx_appointments_owner_id ON appointments(owner_id);
CREATE INDEX idx_appointments_date ON appointments(date);
CREATE INDEX idx_appointments_status ON appointments(status);

-- Meeting-related indexes
CREATE INDEX idx_appointments_meeting_mode ON appointments(meeting_mode);
CREATE INDEX idx_appointments_meeting_status ON appointments(meeting_status);
CREATE INDEX idx_appointments_zoom_meeting_id ON appointments(zoom_meeting_id);

-- Calendar index
CREATE INDEX idx_appointments_calendar_event_id ON appointments(calendar_event_id);

-- Composite indexes for common queries
CREATE INDEX idx_appointments_owner_date ON appointments(owner_id, date);
CREATE INDEX idx_appointments_participant ON appointments(participant_type, participant_id);
```

---

## Appendix D: Audit Trail

Track changes for accountability in ATS systems:

```sql
CREATE TABLE appointment_audit_log (
    id SERIAL PRIMARY KEY,
    appointment_id INTEGER REFERENCES appointments(id),
    action VARCHAR(50) NOT NULL,  -- created, updated, deleted, meeting_retry, etc.
    changed_by INTEGER REFERENCES users(id),
    changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    previous_values JSONB,
    new_values JSONB,
    ip_address VARCHAR(45),
    user_agent TEXT
);
```

### Logged Actions

| Action | Logged Fields | Description |
|--------|-------------|-------------|
| `created` | all fields | New appointment created |
| `updated_time` | old_time → new_time | Appointment rescheduled |
| `updated_meeting_mode` | old_mode → new_mode | Meeting mode changed |
| `meeting_retry` | who retried | Meeting retry triggered |
| `meeting_failed` | error message | Meeting creation failed |
| `cancelled` | who cancelled | Appointment cancelled |

### Sample Audit Log Entry

```json
{
    "appointment_id": 789,
    "action": "updated_time",
    "changed_by": 123,
    "changed_at": "2026-04-18T10:30:00Z",
    "previous_values": { "start_time": "14:00:00" },
    "new_values": { "start_time": "15:00:00" },
    "ip_address": "192.168.1.100",
    "user_agent": "Mozilla/5.0..."
}
```

---

## Appendix E: Calendar Strategy Clarification

### Clear Rule: Zoom vs Google Meet

| meeting_mode | Calendar Entry | Where to Put Link |
|--------------|----------------|-------------------|
| `auto_zoom` | Add to Calendar | Put Zoom link in **description/location** field |
| `auto_meet` (future) | Use conferenceData | Use Google's conferenceData field |
| `custom_url` | Add to Calendar | Put custom URL in **location** field |

**Implementation for Zoom:**
```javascript
const calendarEvent = {
    summary: appointment.title,
    description: appointment.description + '\n\n' +
        'Meeting Link: ' + appointment.meeting_link,
    location: appointment.meeting_link,  // Also put in location for easy access
    start: { dateTime: startDateTime, timeZone: appointment.timezone },
    end: { dateTime: endDateTime, timeZone: appointment.timezone }
};
```

**Why not conferenceData for Zoom?**
- conferenceData is designed for Google Meet
- Zoom links work better in description/location
- Keeps provider logic separated

---

## Appendix F: Performance Considerations

- Calendar sync should be async (non-blocking)
- Meeting provisioning should be async
- Add caching for frequently accessed appointments
- Use database indexes on `meeting_mode`, `meeting_status`
- Consider connection pooling for external APIs (Zoom, Google)