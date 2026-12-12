import Cocoa
import UserNotifications
import os

let logger = Logger(subsystem: "local.todos.notifier", category: "notifier")
/// Logs publicly to the unified log and to stderr (the LaunchAgent log file).
func say(_ s: String) {
  logger.log("\(s, privacy: .public)")
  FileHandle.standardError.write(Data("\(Date()) \(s)\n".utf8))
}

// Base URL: TODOS_URL env, then the `baseURL` default (also settable with `-baseURL URL` at launch).
let base: String = {
  let raw = ProcessInfo.processInfo.environment["TODOS_URL"]
    ?? UserDefaults.standard.string(forKey: "baseURL") ?? "http://127.0.0.1:4747"
  return raw.hasSuffix("/") ? String(raw.dropLast()) : raw
}()

struct Reminder: Decodable {
  let id: String
  let title: String
  let body: String
  let kind: String
}

final class Notifier: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, URLSessionDataDelegate {
  let center = UNUserNotificationCenter.current()
  var stream: URLSession!
  var task: URLSessionDataTask?
  var buffer = Data()
  var backoff = 1.0
  var authorized = false
  var lastStatus = -1

  func applicationDidFinishLaunching(_ note: Notification) {
    say("Todos Notifier starting, server \(base)")
    let config = URLSessionConfiguration.default
    config.timeoutIntervalForRequest = 60  // server pings every 15s
    config.timeoutIntervalForResource = 365 * 86400
    stream = URLSession(configuration: config, delegate: self, delegateQueue: .main)

    center.delegate = self
    let actions = [
      UNNotificationAction(identifier: "open", title: "Open", options: [.foreground]),
      UNNotificationAction(identifier: "snooze1h", title: "Snooze 1h"),
      UNNotificationAction(identifier: "snooze3h", title: "Snooze 3h"),
      UNNotificationAction(identifier: "done", title: "Done"),
    ]
    center.setNotificationCategories([UNNotificationCategory(identifier: "todo", actions: actions, intentIdentifiers: [])])
    center.requestAuthorization(options: [.alert, .sound]) { granted, error in
      say("requestAuthorization granted=\(granted) error=\(error.map { String(describing: $0) } ?? "nil")")
      self.checkAuth()
    }
    // Permission can be granted or revoked later in System Settings.
    Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in self.checkAuth() }
  }

  /// Register as the notifier only while notifications are allowed, so the server falls back to osascript otherwise.
  func checkAuth() {
    center.getNotificationSettings { s in
      let ok = s.authorizationStatus == .authorized || s.authorizationStatus == .provisional
      DispatchQueue.main.async {
        let status = s.authorizationStatus.rawValue
        if status != self.lastStatus { say("notification authorizationStatus=\(status) (0 notDetermined, 1 denied, 2 authorized)") }
        self.lastStatus = status
        self.authorized = ok
        if ok { self.connect() } else { self.task?.cancel() }
      }
    }
  }

  func connect() {
    guard task == nil, authorized else { return }
    var req = URLRequest(url: URL(string: "\(base)/events?client=notifier")!)
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    buffer = Data()
    task = stream.dataTask(with: req)
    task!.resume()
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                  completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    say("events connected status=\(status)")
    if status == 200 { backoff = 1 }
    completionHandler(status == 200 ? .allow : .cancel)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    buffer.append(data)
    let sep = Data("\n\n".utf8)
    while let r = buffer.range(of: sep) {
      let block = String(decoding: buffer[buffer.startIndex..<r.lowerBound], as: UTF8.self)
      buffer.removeSubrange(buffer.startIndex..<r.upperBound)
      handle(block)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard task === self.task else { return }
    self.task = nil
    say("events disconnected: \(error?.localizedDescription ?? "closed"); retry in \(Int(backoff))s")
    DispatchQueue.main.asyncAfter(deadline: .now() + backoff) { self.connect() }
    backoff = min(backoff * 2, 30)
  }

  func handle(_ block: String) {
    var event = "message", payload = ""
    for line in block.split(separator: "\n") {
      if line.hasPrefix("event:") { event = line.dropFirst(6).trimmingCharacters(in: .whitespaces) }
      if line.hasPrefix("data:") { payload += line.dropFirst(5).trimmingCharacters(in: .whitespaces) }
    }
    guard event == "reminder" else { return }
    guard let r = try? JSONDecoder().decode(Reminder.self, from: Data(payload.utf8)) else {
      say("bad reminder payload: \(payload)")
      return
    }
    let content = UNMutableNotificationContent()
    content.title = r.title
    content.body = r.body
    content.sound = .default
    content.categoryIdentifier = "todo"
    content.userInfo = ["id": r.id, "base_url": base]
    center.add(UNNotificationRequest(identifier: "\(r.id)-\(r.kind)", content: content, trigger: nil)) { error in
      say("posted \(r.kind) \(r.id) error=\(error.map { String(describing: $0) } ?? "nil")")
    }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                              withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    done([.banner, .list, .sound])
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler done: @escaping () -> Void) {
    let info = response.notification.request.content.userInfo
    guard let id = info["id"] as? String, !id.isEmpty else { return done() }
    let source = info["base_url"] as? String ?? base
    say("action \(response.actionIdentifier) on \(id)")
    switch response.actionIdentifier {
    case "snooze1h": post(source, "api/todos/\(id)/snooze", ["for": "1h"], done)
    case "snooze3h": post(source, "api/todos/\(id)/snooze", ["for": "3h"], done)
    case "done": post(source, "api/todos/\(id)/done", nil, done)
    case "open", UNNotificationDefaultActionIdentifier:
      if let url = URL(string: "\(source)/#\(id)") { NSWorkspace.shared.open(url) }
      done()
    default: done()
    }
  }

  func post(_ source: String, _ path: String, _ body: [String: String]?, _ done: @escaping () -> Void) {
    var req = URLRequest(url: URL(string: "\(source)/\(path)")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: body ?? [:])
    URLSession.shared.dataTask(with: req) { _, response, error in
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      say("POST \(path) status=\(status) error=\(error?.localizedDescription ?? "nil")")
      if status != 200 {
        let c = UNMutableNotificationContent()
        c.title = "Todos: action failed"
        c.body = "POST /\(path) returned \(status). Is the todos server running?"
        self.center.add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
      }
      done()
    }.resume()
  }
}

let app = NSApplication.shared
let delegate = Notifier()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
