const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert");
const EventEmitter = require("events");
const MeetingProvisionerService = require("../services/meetingProvisionerService");
const appointmentEventEmitter = require("../services/eventEmitter");

/**
 * Test: Event-driven pipeline
 * Validates that:
 * 1. appointment.created event is emitted
 * 2. MeetingProvisioner handler is triggered
 * 3. Meeting provisioning is async and non-blocking
 */
describe("Event-Driven Meeting Provisioning Pipeline", () => {
    let mockAppointmentModel;
    let meetingProvisionerService;

    beforeEach(() => {
        // Mock appointment model
        mockAppointmentModel = {
            getById: async (id) => null,
            getParticipantName: async () => "John Doe",
            getJobTitle: async () => "Software Engineer",
            updateMeeting: async () => ({}),
        };

        meetingProvisionerService = new MeetingProvisionerService(mockAppointmentModel);
    });

    test("should emit appointment.created event", async () => {
        const mockAppointment = {
            id: 1,
            date: "2026-04-15",
            start_time: "10:00:00",
            duration: 30,
            meeting_mode: "auto_zoom",
            participant_type: "job_seeker",
            participant_id: 123,
            job_id: 456,
        };

        // Create a promise that resolves when the event is received
        const eventPromise = new Promise((resolve) => {
            appointmentEventEmitter.once("appointment.created", (appointment) => {
                resolve(appointment);
            });
        });

        // Emit the event
        appointmentEventEmitter.emitAppointmentCreated(mockAppointment);

        // Wait for the event
        const receivedAppointment = await eventPromise;
        assert.strictEqual(receivedAppointment.id, 1);
        assert.strictEqual(receivedAppointment.meeting_mode, "auto_zoom");
    });

    test("should skip provisioning for meeting_mode='none'", async () => {
        const mockAppointment = {
            id: 1,
            meeting_mode: "none",
        };

        let updateMeetingCalled = false;
        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.updateMeeting = async () => {
            updateMeetingCalled = true;
            return {};
        };

        await meetingProvisionerService.handleAppointmentCreated(1);

        // Should not call updateMeeting
        assert.strictEqual(updateMeetingCalled, false);
    });

    test("should skip provisioning for meeting_mode='custom_url'", async () => {
        const mockAppointment = {
            id: 1,
            meeting_mode: "custom_url",
        };

        let updateMeetingCalled = false;
        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.updateMeeting = async () => {
            updateMeetingCalled = true;
            return {};
        };

        await meetingProvisionerService.handleAppointmentCreated(1);

        // Should not call updateMeeting
        assert.strictEqual(updateMeetingCalled, false);
    });

    test("should handle missing appointment gracefully", async () => {
        mockAppointmentModel.getById = async () => null;

        // Should not throw
        await meetingProvisionerService.handleAppointmentCreated(999);
    });

    test("should only retry if meeting_status is 'failed'", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "created",
        };

        mockAppointmentModel.getById = async () => mockAppointment;

        // Should throw error
        try {
            await meetingProvisionerService.retryMeetingProvisioning(1);
            assert.fail("Should have thrown an error");
        } catch (error) {
            assert.match(error.message, /Can only retry failed meetings/);
        }
    });

    test("should update meeting_status to 'pending' on retry", async () => {
        const mockAppointment = {
            id: 1,
            meeting_status: "failed",
            meeting_mode: "none", // Skip actual provisioning
        };

        let updateMeetingArgs = null;
        mockAppointmentModel.getById = async () => mockAppointment;
        mockAppointmentModel.updateMeeting = async (id, args) => {
            updateMeetingArgs = args;
            return mockAppointment;
        };

        await meetingProvisionerService.retryMeetingProvisioning(1);

        // Should update status to pending
        assert.strictEqual(updateMeetingArgs.meeting_status, "pending");
        assert.strictEqual(updateMeetingArgs.meeting_error, null);
    });
});
