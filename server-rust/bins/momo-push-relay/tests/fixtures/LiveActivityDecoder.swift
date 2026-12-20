// ADR-0204 LA3-3 wire probe. Run with the shared mock APNs fixture as argument.
import Foundation

enum Status: String, Codable, CaseIterable {
    case queued, claimed, running, paused, awaiting_approval, delayed
    case succeeded, failed, timed_out, cancelled, ended
}

struct ContentState: Codable {
    let status: Status
    let selectedAt: Int64?
    let lastConfirmedAt: Int64

    enum CodingKeys: String, CodingKey {
        case status
        case selectedAt = "selected_at"
        case lastConfirmedAt = "last_confirmed_at"
    }
}

struct Payload: Decodable {
    struct APS: Decodable {
        let timestamp: Int64
        let event: String
        let content: ContentState
        let stale: Int64?
        let dismissal: Int64?

        enum CodingKeys: String, CodingKey {
            case timestamp, event
            case content = "content-state"
            case stale = "stale-date"
            case dismissal = "dismissal-date"
        }
    }
    let aps: APS
}

struct Examples: Decodable {
    let payloads: [Payload]
}

let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let items = try JSONDecoder().decode(Examples.self, from: data).payloads.map(\.aps)
precondition(items.map { $0.content.status } == [.running, .awaiting_approval, .succeeded, .ended])
precondition(items.map(\.event) == ["update", "update", "end", "end"])
precondition(items.map(\.timestamp) == [1797340920, 1797341040, 1797341500, 1797341560])
precondition(items.map { $0.content.selectedAt } == [1797340800, 1797340800, 1797340800, 0])
precondition(items.map { $0.content.lastConfirmedAt } == [1797340920, 1797341040, 1797341500, 0])
precondition(items.map(\.stale) == [1797341220, 1797341340, nil, nil])
precondition(items.map(\.dismissal) == [nil, nil, 1797341800, 1797341560])

// A local-only LA3-5 example. Never send these fields to the relay.
struct Attributes: Encodable {
    let ws: UUID
    let ch: UUID
    let run: UUID
    let logoKey: String
    let title: String
}

let encoder = JSONEncoder()
let id = UUID(uuidString: "019b2c10-4b2a-7c10-8a11-000000000001")!
let fixed = Attributes(ws: id, ch: id, run: id, logoKey: "opencode", title: "작업")
let fixedBytes = try encoder.encode(fixed).count
let maximumSeconds: Int64 = 253_402_300_799
let maxStateBytes = try Status.allCases.map { status in
    let state = ContentState(status: status, selectedAt: maximumSeconds, lastConfirmedAt: maximumSeconds)
    return try encoder.encode(state).count
}.max()!
for item in items {
    let bytes = try encoder.encode(item.content).count
    precondition(bytes <= maxStateBytes && fixedBytes + bytes <= 4096)
}
precondition(fixedBytes + maxStateBytes <= 4096)
print("fixed=\(fixedBytes) maxState=\(maxStateBytes) remainingForFixed=\(4096 - maxStateBytes)")
