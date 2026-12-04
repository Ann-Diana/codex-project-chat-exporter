export class ExportError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ExportError";
    this.code = code;
    if (details.relationStatus) this.relationStatus = details.relationStatus;
  }
}
