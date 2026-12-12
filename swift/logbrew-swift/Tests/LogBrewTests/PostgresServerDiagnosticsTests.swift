import Foundation
import LogBrew
import Testing

@Suite("Postgres server diagnostics")
struct PostgresServerDiagnosticsTests {
    @Test("unique violations record SQLSTATE and constraint without message, detail, or row values")
    func uniqueViolation() throws {
        let client = try richClient()
        let error = PSQLError(fields: [
            .sqlState: "23505",
            .constraintName: "users_email_key",
            .message: "duplicate key value violates unique constraint server-message-marker",
            .detail: "Key (email)=(row-value-marker@example.test) already exists.",
        ])
        let issue = IssueAttributes.fromError(
            error,
            evidence: IssueDiagnosticEvidence(missingFields: ["request.body"]),
            metadata: ["routeTemplate": "/signup"],
        )
        try client.issue("postgres", timestamp: "2026-08-06T10:00:01Z", attributes: issue)

        let json = try client.previewJSON()
        let attributes = try richParsedAttributes(client)
        let metadata = try #require(attributes["metadata"] as? [String: Any])
        #expect(metadata["db.system.name"] as? String == "postgresql")
        #expect(metadata["db.response.status_code"] as? String == "23505")
        #expect(metadata["db.constraint.name"] as? String == "users_email_key")
        #expect(metadata["routeTemplate"] as? String == "/signup")
        let evidence = try #require(attributes["evidence"] as? [String: Any])
        #expect(evidence["likelyRootCause"] as? String == "PostgreSQL SQLSTATE 23505 on constraint users_email_key")
        #expect(evidence["missingFields"] as? [String] == ["request.body"])
        #expect(!json.contains("server-message-marker"))
        #expect(!json.contains("row-value-marker"))
    }

    @Test("application values win and unsafe server fields stay out without dropping the issue")
    func applicationPriorityAndUnsafeFields() throws {
        let client = try richClient()
        let issues = [
            IssueAttributes.fromError(
                PSQLError(fields: [.sqlState: "23505", .constraintName: "users_email_key"]),
                evidence: IssueDiagnosticEvidence(likelyRootCause: "Email is already registered."),
                metadata: ["db.constraint.name": "app-owned"],
            ),
            IssueAttributes.fromError(PSQLError(fields: [.sqlState: "23505", .constraintName: "users\nemail"])),
            IssueAttributes.fromError(PSQLError(fields: [.sqlState: "2350\n"])),
            IssueAttributes.fromError(PSQLError(fields: [.sqlState: "2350"])),
        ]
        for (index, issue) in issues.enumerated() {
            try client.issue("postgres-\(index)", timestamp: "2026-08-06T10:00:01Z", attributes: issue)
        }

        let attributes = try richParsedEvents(client).map { try #require($0["attributes"] as? [String: Any]) }
        let owned = try #require(attributes[0]["metadata"] as? [String: Any])
        #expect(owned["db.constraint.name"] as? String == "app-owned")
        #expect(owned["db.response.status_code"] as? String == "23505")
        let ownedEvidence = try #require(attributes[0]["evidence"] as? [String: Any])
        #expect(ownedEvidence["likelyRootCause"] as? String == "Email is already registered.")
        let unsafeName = try #require(attributes[1]["metadata"] as? [String: Any])
        #expect(unsafeName["db.response.status_code"] as? String == "23505")
        #expect(unsafeName["db.constraint.name"] == nil)
        let unsafeNameEvidence = try #require(attributes[1]["evidence"] as? [String: Any])
        #expect(unsafeNameEvidence["likelyRootCause"] as? String == "PostgreSQL SQLSTATE 23505")
        for malformed in attributes[2...] {
            #expect(malformed["metadata"] == nil)
            #expect(malformed["evidence"] == nil)
        }
    }
}

/// Copies the stored layout of `PostgresNIO.PSQLError` 1.x, so this test runs without that package.
private struct PSQLError: Error {
    private final class Backing: Sendable {
        let serverInfo: ServerInfo?

        init(serverInfo: ServerInfo?) {
            self.serverInfo = serverInfo
        }
    }

    struct ServerInfo {
        let underlying: ErrorResponse
    }

    struct ErrorResponse {
        let fields: [Field: String]
    }

    enum Field: UInt8, CustomStringConvertible {
        case sqlState = 0x43
        case detail = 0x44
        case message = 0x4D
        case constraintName = 0x6E

        var description: String {
            switch self {
            case .sqlState: "Code"
            case .detail: "Detail"
            case .message: "Message"
            case .constraintName: "Constraint name"
            }
        }
    }

    private let backing: Backing

    init(fields: [Field: String]) {
        backing = Backing(serverInfo: ServerInfo(underlying: ErrorResponse(fields: fields)))
    }
}
