import Foundation

/// SQLSTATE code and constraint name from a PostgresNIO server error.
struct PostgresServerDiagnostics {
    let sqlState: String
    let constraintName: String?

    /// Reads only the SQLSTATE code and constraint name from a `PostgresNIO.PSQLError`.
    ///
    /// PostgresNIO keeps the server fields private, so this reads its stored field table without a
    /// package dependency. It selects entries by PostgreSQL protocol field code (`C` is the SQLSTATE,
    /// `n` is the constraint name) and never copies the message, detail, hint, or query, which can
    /// hold row values. It returns `nil` for other errors and for client-side PostgresNIO errors.
    init?(_ error: any Error) {
        guard let fields = Mirror(reflecting: error)
            .descendant("backing", "serverInfo", "some", "underlying", "fields") as? [AnyHashable: String]
        else {
            return nil
        }
        let field = { (code: Character) in
            fields.first { ($0.key.base as? any RawRepresentable)?.rawValue as? UInt8 == code.asciiValue }?.value
        }
        guard let sqlState = field("C"), sqlState.count == 5,
              sqlState.allSatisfy({ $0.isASCII && ($0.isNumber || $0.isUppercase) })
        else {
            return nil
        }
        self.sqlState = sqlState
        constraintName = field("n").flatMap { containsForbiddenControl($0) ? nil : $0 }
    }

    func metadata(merging app: Metadata?) -> Metadata {
        var result: Metadata = ["db.system.name": "postgresql", "db.response.status_code": .string(sqlState)]
        result["db.constraint.name"] = constraintName.map(MetadataValue.string)
        return result.merging(app ?? [:]) { _, app in app }
    }

    func evidence(merging app: IssueDiagnosticEvidence?) -> IssueDiagnosticEvidence {
        if let app, app.likelyRootCause != nil {
            return app
        }
        let cause = "PostgreSQL SQLSTATE \(sqlState)" + (constraintName.map { " on constraint \($0)" } ?? "")
        return IssueDiagnosticEvidence(
            likelyRootCause: cause,
            likelyFixArea: app?.likelyFixArea,
            impact: app?.impact,
            capturedFields: app?.capturedFields,
            missingFields: app?.missingFields,
            redactedFields: app?.redactedFields,
            truncatedFields: app?.truncatedFields,
        )
    }
}
