export class LabLifecycle {
  #activeTicketId = null;
  #pending = Promise.resolve();

  constructor({ queue, provisioner }) {
    this.queue = queue;
    this.provisioner = provisioner;
  }

  reconcile() {
    const operation = this.#pending.then(() => this.#reconcile());
    this.#pending = operation.catch(() => {});
    return operation;
  }

  async #reconcile() {
    while (true) {
      const desiredTicketId = this.queue.activeTicketId;
      if (desiredTicketId === this.#activeTicketId) return;

      if (this.#activeTicketId) {
        await this.provisioner.destroy(this.#activeTicketId);
        this.#activeTicketId = null;
      }

      const nextTicketId = this.queue.activeTicketId;
      if (!nextTicketId) return;

      await this.provisioner.create(nextTicketId);
      this.#activeTicketId = nextTicketId;
    }
  }

  shutdown() {
    const operation = this.#pending.then(async () => {
      if (!this.#activeTicketId) return;
      await this.provisioner.destroy(this.#activeTicketId);
      this.#activeTicketId = null;
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }
}
