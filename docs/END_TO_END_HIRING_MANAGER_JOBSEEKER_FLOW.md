# End-to-End Flow Guide (Client Testing Overview)

This document explains the **business flow** from start to end for:

- adding a new Hiring Manager,
- Job Seeker onboarding completion,
- timecard submission and approval,
- invoice visibility,
- and how a client can test the complete journey.

This is a **flow guide only** (no technical implementation details).

---

## 1) Goal of This Flow

Validate that the system supports the full staffing lifecycle:

1. Hiring Manager is created and receives portal access.
2. Job Seeker completes onboarding.
3. Approved placement allows Job Seeker timecards.
4. Hiring Manager reviews timecards.
5. Approved timecards appear as invoices.

---

## 2) Actors Involved

- **Admin / Internal Team**
  - Creates Hiring Managers
  - Sends and approves onboarding items
  - Creates/approves placement
- **Job Seeker**
  - Logs in to portal/app
  - Completes onboarding
  - Submits timecards
- **Hiring Manager**
  - Logs in with temporary credentials
  - Resets password on first login
  - Reviews timecards
  - Views invoices

---

## 3) High-Level Journey

1. Admin creates Hiring Manager.
2. Hiring Manager receives temporary login credentials by email.
3. Job Seeker onboarding is sent, submitted, and approved.
4. Placement is approved for the Job Seeker.
5. Job Seeker can now submit timecards.
6. Hiring Manager sees submitted timecards and approves/rejects.
7. Approved timecards become invoice entries.

---

## 4) Detailed Client Test Flow

## A. Hiring Manager Creation and Access

1. Open Hiring Manager creation in admin panel.
2. Fill required Hiring Manager details.
3. Ensure email field is filled correctly in Hiring Manager custom fields.
4. Save the Hiring Manager.

Expected outcome:

- Hiring Manager record is created.
- Portal account is created automatically.
- Temporary password email is sent.

Client test checks:

- Email arrives with login credentials.
- Temporary password login works.
- First login forces password reset.

---

## B. Job Seeker Onboarding Flow

1. Ensure Job Seeker exists and is active.
2. Send onboarding packet/documents to Job Seeker.
3. Job Seeker logs in and submits required onboarding documents/fields.
4. Admin reviews and approves submitted onboarding items.

Expected outcome:

- Required onboarding items move to approved/completed states.
- Job Seeker is considered onboarding-complete for timecard access rules.

Client test checks:

- All required onboarding items are visible.
- Status transitions are correct.
- No pending required onboarding remains.

---

## C. Placement Approval Flow

1. Create placement for the Job Seeker (if not already created).
2. Approve the placement status.
3. Confirm Job Seeker is linked properly to that placement.

Expected outcome:

- Placement is in approved status.
- Timecard access conditions are now satisfied (with onboarding complete).

Client test checks:

- Placement appears in Job Seeker timecard placement list.
- Timecard gate is unlocked.

---

## D. Job Seeker Timecard Submission

1. Job Seeker opens Timecards tab/screen.
2. Creates a new weekly timecard.
3. Saves as draft (optional), edits if needed.
4. Submits timecard.

Expected outcome:

- Timecard status changes to submitted.
- Job Seeker can see current status.
- Hiring Manager receives visibility for review.

Client test checks:

- Timecard appears in Job Seeker list with correct week/hours/rate display.
- Submitted card is visible to correct Hiring Manager.

---

## E. Hiring Manager Review (Home + Timecards)

1. Hiring Manager logs in to app.
2. Home tab shows counters and recent timecards.
3. Time Cards tab shows submitted cards for their scope.
4. Hiring Manager approves or rejects each timecard.

Expected outcome:

- Approved cards change to approved status.
- Rejected cards change to rejected status.
- Home counters update accordingly.

Client test checks:

- Only correct timecards are shown to the right Hiring Manager.
- Approve/reject action is reflected in both HM and Job Seeker views.

---

## F. Invoice Overview

1. Hiring Manager opens Invoices tab.
2. Review generated invoice rows for approved timecards.

Expected outcome:

- Invoice rows include Job Seeker, week, hours, rate, total.
- Total = hours x rate.
- Rate reflects configured business field source.

Client test checks:

- Approved timecards appear in invoice list.
- Rejected/submitted-only cards do not appear as approved invoices.
- Rate and total are accurate for sample records.

---

## 5) Profile Verification

Verify both profiles show expected custom field data:

- Job Seeker Profile
- Hiring Manager Profile

Expected outcome:

- User-friendly labels are shown (not raw field names).
- Values display correctly for personal/contact/address sections.

Client test checks:

- Key fields display expected values.
- Pull-to-refresh updates profile values if changed in admin.

---

## 6) Pull-to-Refresh Verification (Mobile App)

For Hiring Manager tabs:

- Home
- Time Cards
- Invoices
- Profile

Test:

1. Change underlying data (status, profile field, timecard).
2. Pull-to-refresh on each tab.
3. Confirm updated data appears immediately.

---

## 7) Suggested UAT Checklist (Quick)

- Hiring Manager receives credentials after creation.
- First-login password reset works.
- Job Seeker onboarding send/submit/admin approve works.
- Approved onboarding + approved placement enables timecards.
- Job Seeker can submit timecard.
- Hiring Manager can approve/reject.
- Invoice list shows approved records correctly.
- Profile labels/values render correctly for both roles.
- Pull-to-refresh works on all Hiring Manager tabs.

---

## 8) Common Failure Points to Watch During Testing

- Wrong/missing email in record used for portal credentials.
- Onboarding items still pending (not fully approved).
- Placement not truly approved.
- Incorrect mapping between job seeker, placement, and hiring manager.
- Rate field value missing or inconsistent format.

---

## 9) Exit Criteria (Ready for Sign-Off)

The flow is considered pass-ready when:

1. End-to-end user journey works without manual backend intervention.
2. Data consistency is confirmed across admin, Job Seeker app, and Hiring Manager app.
3. Financial values (hours/rate/total) are accurate in invoice view.
4. Role-based access and visibility are correct.

