export class RetryTracker {
    private readonly timestamps: number[] = []

    constructor(
        readonly maxRestarts: number = 3,
        readonly windowMs: number = 30_000
    ) {}

    /** Whether a restart would be allowed right now, without recording one. */
    hasBudget(): boolean {
        const now = Date.now()
        while (this.timestamps.length > 0 && now - this.timestamps[0]! > this.windowMs) {
            this.timestamps.shift()
        }
        return this.timestamps.length < this.maxRestarts
    }

    canRestart(): boolean {
        if (!this.hasBudget()) {
            return false
        }
        this.timestamps.push(Date.now())
        return true
    }

    get restartCount(): number {
        return this.timestamps.length
    }
}
