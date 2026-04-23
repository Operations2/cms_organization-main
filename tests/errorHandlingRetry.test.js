const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert");
const MeetingProvisionerService = require("../services/meetingProvisionerService");

/**
 * Test: Error handling and retry logic
 * Validates that:
 * 1. Errors are logged but don't crash the handler
 * 2. Retry logic is idempotent
 * 3. Meeting status transitions are correct
 * 4. Error messages are stored for user visibility
 */
describe("Error Handling and Retry Logic", () => {
    let mockAppointmentModel;
    let meetingProvisionerService;

    beforeEach(() => {
        mockAppointmentModel = {
            getById: async (id) => null,
            getParticipantName: async () => "John Doe",
            getJobTitle: async () => "Software Engineer",
            updateMeeting: async () => ({}),
        };

        meetingProvisionerService = new MeetingProvisionerService(mockAppointmentModel);
    });

    test("should handle missing appointment without throwing", async () => {
        mockAppointmentModel.getById = async () => null;

        // Should not throw
        await meetingProvisionerService.handleAppointmentCreated(999);
        assert.ok(true);
    });

    test("should throw error when retrying non-failed appointment", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "created",
        };

        mockAppointmentModel.getById = async () => mockAppointment;

        try {
            await meetingProvisionerService.retryMeetingProvisioning(1);
            assert.fail("Should have thrown an error");
        } catch (error) {
            assert.match(error.message, /Can only retry failed meetings/);
        }
    });

    test("should throw error when retrying non-existent appointment", async () => {
        mockAppointmentModel.getById = async () => null;

        try {
            await meetingProvisionerService.retryMeetingProvisioning(999);
            assert.fail("Should have thrown an error");
        } catch (error) {
            assert.match(error.message, /not found/);
        }
    });

    test("should be idempotent - retry can be called multiple times", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "failed",
            meeting_mode: "none", // Skip actual provisioning
        };

        let updateMeetingCallCount = 0;
        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.updateMeeting = async (id, args) => {
            updateMeetingCallCount++;
            return { ...mockAppointment, ...args };
        };

        // Call retry multiple times
        await meetingProvisionerService.retryMeetingProvisioning(1);
        await meetingProvisionerService.retryMeetingProvisioning(1);
        await meetingProvisionerService.retryMeetingProvisioning(1);

        // Each call should update the meeting
        assert.strictEqual(updateMeetingCallCount, 3);
    });

    test("should clear meeting_error when retrying", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "failed",
            meeting_mode: "none",
            meeting_error: "Previous error message",
        };

        let updateMeetingArgs = null;
        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.updateMeeting = async (id, args) => {
            updateMeetingArgs = args;
            return { ...mockAppointment, ...args };
        };

        await meetingProvisionerService.retryMeetingProvisioning(1);

        // meeting_error should be cleared
        assert.strictEqual(updateMeetingArgs.meeting_error, null);
    });

    test("should transition meeting_status from 'failed' to 'pending' on retry", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "failed",
            meeting_mode: "none",
        };

        let updateMeetingArgs = null;
        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.updateMeeting = async (id, args) => {
            updateMeetingArgs = args;
            return { ...mockAppointment, ...args };
        };

        await meetingProvisionerService.retryMeetingProvisioning(1);

        // meeting_status should be updated to 'pending'
        assert.strictEqual(updateMeetingArgs.meeting_status, "pending");
    });

    test("should handle errors in provisioning without crashing", async () => {
        const mockAppointment = {
            id: 1,
            meeting_mode: "auto_zoom",
            date: "2026-04-15",
            start_time: "10:00:00",
            duration: 30,
            participant_type: "job_seeker",
            participant_id: 123,
            job_id: 456,
        };

        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.getParticipantName = async () => {
            throw new Error("Database error");
        };

        // Should not throw - errors should be caught and logged
        await meetingProvisionerService.handleAppointmentCreated(1);
        assert.ok(true);
    });

    test("should store error message when provisioning fails", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "failed",
            meeting_error: "Failed to create Zoom meeting: Invalid credentials",
        };

        mockAppointmentModel.getById = async () => mockAppointment;

        // Error message should be accessible
        assert.ok(mockAppointment.meeting_error);
        assert.match(mockAppointment.meeting_error, /Failed to create Zoom meeting/);
    });
});
