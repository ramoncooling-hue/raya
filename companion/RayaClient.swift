import Foundation

final class RayaSSEClient {
    private let baseURL = "http://127.0.0.1:8790"
    private var streamTask: Task<Void, Never>?

    var onEvent: ((String, String) -> Void)?
    var onConnectionState: ((Bool) -> Void)?

    func start() {
        stop()
        streamTask = Task.detached(priority: .utility) { [weak self] in
            await self?.runLoop()
        }
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
    }

    private func runLoop() async {
        while !Task.isCancelled {
            guard let url = URL(string: "\(baseURL)/api/v6/events") else { return }
            var req = URLRequest(url: url)
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            do {
                let (bytes, response) = try await URLSession.shared.bytes(for: req)
                if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                    await MainActor.run { [weak self] in self?.onConnectionState?(true) }
                }
                var currentEvent = "message"
                var currentData = ""
                for try await rawLine in bytes.lines {
                    if Task.isCancelled { break }
                    let line = rawLine.trimmingCharacters(in: .newlines)
                    if line.isEmpty {
                        if !currentData.isEmpty {
                            let ev = currentEvent
                            let payload = currentData
                            await MainActor.run { [weak self] in self?.onEvent?(ev, payload) }
                        }
                        currentEvent = "message"
                        currentData = ""
                    } else if line.hasPrefix("event:") {
                        currentEvent = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
                    } else if line.hasPrefix("data:") {
                        let piece = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
                        currentData = currentData.isEmpty ? piece : (currentData + "\n" + piece)
                    }
                }
            } catch {
                await MainActor.run { [weak self] in self?.onConnectionState?(false) }
            }
            try? await Task.sleep(nanoseconds: 5_000_000_000)
        }
    }
}

enum RayaAPI {
    private static let baseURL = "http://127.0.0.1:8790"

    static func fetchOverview(completion: @escaping (Bool, [PendingApproval]) -> Void) {
        guard let url = URL(string: "\(baseURL)/api/v6/home/overview") else {
            completion(false, [])
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3.0
        URLSession.shared.dataTask(with: req) { data, response, error in
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                DispatchQueue.main.async { completion(false, []) }
                return
            }

            let rawList = (json["needsYou"] as? [[String: Any]])
                ?? (json["approvals"] as? [[String: Any]])
                ?? []

            let approvals: [PendingApproval] = rawList.compactMap { item in
                guard let id = item["id"] as? String else { return nil }
                let status = (item["status"] as? String) ?? "pending"
                if status != "pending" { return nil }
                return PendingApproval(
                    id: id,
                    kind: (item["kind"] as? String) ?? "approval",
                    title: (item["title"] as? String) ?? "待你拍板确认",
                    agent: (item["agent"] as? String) ?? "Agent",
                    workspaceName: (item["workspaceName"] as? String)
                        ?? (item["workspace_id"] as? String)
                        ?? "项目"
                )
            }
            DispatchQueue.main.async { completion(true, approvals) }
        }.resume()
    }

    static func approve(_ ap: PendingApproval, completion: @escaping () -> Void) {
        let encodedId = ap.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ap.id
        let path = ap.kind == "decision_gate"
            ? "/api/v6/orch/gate/\(encodedId)/resolve"
            : "/api/v6/approvals/\(encodedId)/decide"
        guard let url = URL(string: "\(baseURL)\(path)") else {
            completion()
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = ["decision": "approve", "reason": "桌面精灵一键批准"]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async { completion() }
        }.resume()
    }
}
