const EventEmitter = require("events");

/**
 * AppointmentEventEmitter
 * Emits events for appointment lifecycle
 * Used to trigger async handlers like meeting provisioning
 */
class AppointmentEventEmitter extends EventEmitter {
    /**
     * Emit appointment.created event
     * @param {Object} appointment - The created appointment object
     */
    emitAppointmentCreated(appointment) {
        this.emit("appointment.created", appointment);
    }
}

// Export singleton instance
module.exports = new AppointmentEventEmitter();
