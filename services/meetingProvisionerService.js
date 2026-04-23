const { createZoomMeeting, formatZoomDateTime } = require("./zoomService");

/**
 * MeetingProvisionerService
 * Handles async meeting provisioning after appointment creation
 * Decoupled from appointment creation - non-blocking
 */
class MeetingProvisionerService {
    constructor(appointmentModel) {
        this.appointmentModel = appointmentModel;
    }

    /**
     * Handle appointment.created event
     * This runs asynchronously and does NOT block appointment creation
     * Includes idempotency check to prevent duplicate meetings
     * @param {number} appointmentId - The ID of the created appointment
     */
    async handleAppointmentCreated(appointmentId) {
        try {
            const appointment = await this.appointmentModel.getById(appointmentId);

            if (!appointment) {
                console.error(`Appointment ${appointmentId} not found`);
                return;
            }

            // Skip if no meeting needed
            if (appointment.meeting_mode === "none") {
                console.log(`Skipping meeting provisioning for appointment ${appointmentId} (meeting_mode: none)`);
                await this.appointmentModel.updateMeeting(appointmentId, { meeting_status: 'not_required' });
                return;
            }

            // Skip if custom URL - already stored in create
            if (appointment.meeting_mode === "custom_url") {
                console.log(`Skipping meeting provisioning for appointment ${appointmentId} (meeting_mode: custom_url)`);
                await this.appointmentModel.updateMeeting(appointmentId, {
                    meeting_status: 'created',
                    meeting_provider: 'custom'
                });
                return;
            }

            // IDEMPOTENCY CHECK: If already created successfully, skip
            if (appointment.meeting_status === 'created' && appointment.zoom_meeting_id) {
                console.log(`Skipping - Zoom meeting ${appointment.zoom_meeting_id} already exists for appointment ${appointmentId}`);
                return;
            }

            // IDEMPOTENCY CHECK: If already pending/created, check if needs retry
            if (appointment.meeting_status === 'pending' && appointment.zoom_meeting_id) {
                console.log(`Skipping - Meeting already provisioning for appointment ${appointmentId}`);
                return;
            }

            // Provision meeting based on mode
            if (appointment.meeting_mode === "auto_zoom") {
                await this.provisionZoomMeeting(appointment);
            }
        } catch (error) {
            console.error(`Error provisioning meeting for appointment ${appointmentId}:`, error);
            // Don't throw - this is async and shouldn't crash the handler
        }
    }

    /**
     * Provision Zoom meeting
     * @param {Object} appointment - The appointment object
     */
    async provisionZoomMeeting(appointment) {
        console.log('[provisionZoomMeeting] Starting for appointment:', appointment.id);
        console.log('[provisionZoomMeeting] date:', appointment.date, 'start_time:', appointment.start_time, 'duration:', appointment.duration);
        
        try {
            // Get participant name for meeting topic
            const participantName = await this.appointmentModel.getParticipantName(
                appointment.participant_type,
                appointment.participant_id
            );

            // Get job title if job_id exists
            let jobTitle = null;
            if (appointment.job_id) {
                jobTitle = await this.appointmentModel.getJobTitle(appointment.job_id);
            }

            // Build meeting topic
            let topic = "Meeting";
            if (jobTitle) {
                topic = `${jobTitle} - ${participantName}`;
            } else {
                topic = `Meeting - ${participantName}`;
            }

            // Format datetime for Zoom
            const zoomStartTime = formatZoomDateTime(
                appointment.date,
                appointment.start_time,
                appointment.timezone || "UTC"
            );

            // Create Zoom meeting
            const zoomMeeting = await createZoomMeeting({
                topic: topic,
                start_time: zoomStartTime,
                duration: appointment.duration,
                timezone: appointment.timezone || "UTC",
                settings: {
                    join_before_host: appointment.join_before_host || false,
                    waiting_room: appointment.waiting_room !== false, // Default true
                },
            });

            // Update appointment with success
            await this.appointmentModel.updateMeeting(appointment.id, {
                meeting_status: "created",
                meeting_provider: "zoom",
                meeting_link: zoomMeeting.join_url,
                meeting_error: null,
                zoom_meeting_id: zoomMeeting.id,
                zoom_join_url: zoomMeeting.join_url,
                zoom_start_url: zoomMeeting.start_url,
                zoom_password: zoomMeeting.password,
            });

            console.log(`✅ Zoom meeting created for appointment ${appointment.id}`);
        } catch (error) {
            console.error(`❌ Zoom API error for appointment ${appointment.id}:`, error);

            // Update appointment with failure
            await this.appointmentModel.updateMeeting(appointment.id, {
                meeting_status: "failed",
                meeting_error: error.message || "Failed to create Zoom meeting",
            });
        }
    }

    /**
     * Retry meeting provisioning
     * Called when user clicks "Retry" button
     * @param {number} appointmentId - The ID of the appointment to retry
     * @returns {Object} Updated appointment
     */
    async retryMeetingProvisioning(appointmentId) {
        try {
            const appointment = await this.appointmentModel.getById(appointmentId);

            if (!appointment) {
                throw new Error(`Appointment ${appointmentId} not found`);
            }

            // Only retry if failed
            if (appointment.meeting_status !== "failed") {
                throw new Error("Can only retry failed meetings");
            }

            // Update status to pending
            await this.appointmentModel.updateMeeting(appointmentId, {
                meeting_status: "pending",
                meeting_error: null,
            });

            // Retry provisioning
            if (appointment.meeting_mode === "auto_zoom") {
                await this.provisionZoomMeeting(appointment);
            }

            return await this.appointmentModel.getById(appointmentId);
        } catch (error) {
            console.error(`Error retrying meeting provisioning for appointment ${appointmentId}:`, error);
            throw error;
        }
    }
}

module.exports = MeetingProvisionerService;
