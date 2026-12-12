// todos-ai: turn free text into todo fields with Apple's on-device model.
//   todos-ai "text"     one request, one JSON line on stdout
//   todos-ai --serve    JSON lines: {"id","text","projects","project_names","prefixes"} in, {"id","ok","result"|"error","ms"} out
//                       ("categories" is read when "projects" is absent, for older servers)
// The @Generable macro plugin ships only with Xcode, so TodoParse conforms to Generable by hand.
import Foundation
import FoundationModels

let defaultProjects = ["general", "on-call"]
/// Hints for well-known project slugs; other slugs rely on their own meaning.
let projectHints = [
  "on-call": "on-call for pages, alerts, incidents, or outages",
]

struct TodoParse: Generable {
  /// Set per request before generating, so the schema offers only the current project slugs.
  static var projectNames = defaultProjects

  var title: String
  var project: String
  var tags: [String]
  var due: String?
  var remind: String?
  var every: String?
  var waiting_on: String?
  var link: String?

  static var generationSchema: GenerationSchema {
    GenerationSchema(type: Self.self, properties: [
      .init(name: "title", description: "The task text with the due, remind, every, and link phrases removed. Keep ticket ids and people.", type: String.self),
      .init(name: "project", description: "One of \(projectNames.joined(separator: ", ")), or none.",
            type: String.self, guides: [.anyOf(projectNames + ["none"])]),
      .init(name: "tags", description: "Lowercase tags: ticket ids like abc-123, PR numbers like pr-123, and clear topic words. At most 3.",
            type: [String].self, guides: [.maximumCount(3)]),
      .init(name: "due", description: "Deadline phrase copied verbatim from the text, such as fri 5pm or before standup friday.", type: String?.self),
      .init(name: "remind", description: "Reminder phrase copied verbatim, such as in 2 hours or tomorrow afternoon. Use it when the text says remind me.", type: String?.self),
      .init(name: "every", description: "Repeat interval copied verbatim, such as every 3 hours or daily.", type: String?.self),
      .init(name: "waiting_on", description: "The person named after waiting on or follow up with.", type: String?.self),
      .init(name: "link", description: "A URL from the text.", type: String?.self),
    ])
  }

  init(_ c: GeneratedContent) throws {
    title = try c.value(forProperty: "title")
    project = try c.value(forProperty: "project")
    tags = try c.value(forProperty: "tags")
    due = try c.value(String?.self, forProperty: "due")
    remind = try c.value(String?.self, forProperty: "remind")
    every = try c.value(String?.self, forProperty: "every")
    waiting_on = try c.value(String?.self, forProperty: "waiting_on")
    link = try c.value(String?.self, forProperty: "link")
  }

  var generatedContent: GeneratedContent {
    GeneratedContent(properties: [
      "title": title, "project": project, "tags": tags, "due": due, "remind": remind,
      "every": every, "waiting_on": waiting_on, "link": link,
    ])
  }

  var json: [String: Any] {
    let opt: (String?) -> Any = { s in
      guard let s = s?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return NSNull() }
      return s
    }
    return ["title": title, "project": project == "none" ? NSNull() : project, "tags": tags,
            "due": opt(due), "remind": opt(remind), "every": opt(every), "waiting_on": opt(waiting_on), "link": opt(link)]
  }
}

func instructions(projects: [String], names: [String: String], prefixes: [String]) -> String {
  let f = DateFormatter()
  f.dateFormat = "EEEE yyyy-MM-dd HH:mm"
  let hints = projects.compactMap { projectHints[$0] }.joined(separator: ". ")
  let ids = prefixes.isEmpty ? "" : " Ticket ids start with one of: \(prefixes.joined(separator: ", "))."
  let fallback = projects.contains("general") ? "Use general only when no other project fits." : "Use none when no project fits."
  let listed = projects.map { slug in names[slug].map { $0.lowercased() == slug ? slug : "\(slug) (\($0))" } ?? slug }.joined(separator: ", ")
  return """
    You extract todo fields from one line a person typed. Today is \(f.string(from: Date())) local time.
    Copy time phrases exactly as written. Never compute or invent dates. Leave a field empty when the text does not say it.
    Projects, as slug (name): \(listed). Answer with the slug of the project the text refers to: the text names its slug or name, or is about its topic. \(hints.isEmpty ? "" : hints + ". ")\(fallback)\(ids)
    Example: with a project "billing (Billing)", "send billing invoice reminders fri" gives project billing.
    Tags come from words in the text, never from the project.
    Example: "follow up with Sam on ABC-42 tomorrow 2pm" gives title "Follow up with Sam on ABC-42", project none or general, tags ["abc-42"], remind "tomorrow 2pm", waiting_on "Sam".
    Example: "review PR 123 by fri" gives title "Review PR 123", tags ["pr-123"], due "fri".
    Example: "fix login bug, remind me every 2 hours" gives title "Fix login bug", tags ["login"], every "every 2 hours".
    Example: "buy milk" gives title "buy milk", tags [].
    """
}

func availabilityError() -> String? {
  switch SystemLanguageModel.default.availability {
  case .available: return nil
  case .unavailable(let reason): return "model unavailable: \(reason)"
  }
}

/// One session per request keeps the transcript at a single turn; the next one is prewarmed while idle.
final class Parser {
  var session: LanguageModelSession?
  var key = ""

  /// Prewarmed sessions are reused only when the request carries the same projects and prefixes.
  func fresh(_ projects: [String], _ names: [String: String], _ prefixes: [String]) -> LanguageModelSession {
    let s = LanguageModelSession(instructions: instructions(projects: projects, names: names, prefixes: prefixes))
    s.prewarm()
    key = Parser.key(projects, names, prefixes)
    return s
  }

  static func key(_ projects: [String], _ names: [String: String], _ prefixes: [String]) -> String {
    (projects.map { "\($0)=\(names[$0] ?? "")" } + ["|"] + prefixes).joined(separator: ",")
  }

  func parse(_ text: String, projects: [String] = defaultProjects, names: [String: String] = [:], prefixes: [String] = []) async -> [String: Any] {
    TodoParse.projectNames = projects
    let start = Date()
    var out: [String: Any] = [:]
    if let err = availabilityError() {
      out = ["ok": false, "error": err]
    } else {
      let wanted = Parser.key(projects, names, prefixes)
      let s = (session != nil && key == wanted) ? session! : fresh(projects, names, prefixes)
      session = nil
      do {
        let r = try await s.respond(to: text, generating: TodoParse.self, options: GenerationOptions(temperature: 0))
        out = ["ok": true, "result": r.content.json]
      } catch {
        out = ["ok": false, "error": String(describing: error)]
      }
      session = fresh(projects, names, prefixes)
    }
    out["ms"] = Int(Date().timeIntervalSince(start) * 1000)
    return out
  }
}

func emit(_ obj: [String: Any]) {
  let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes])) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}

@main
struct Main {
  static func main() async {
    let args = Array(CommandLine.arguments.dropFirst())
    let parser = Parser()
    guard args.first == "--serve" else {
      guard !args.isEmpty else {
        FileHandle.standardError.write(Data("usage: todos-ai \"text\" | todos-ai --serve\n".utf8))
        exit(2)
      }
      emit(await parser.parse(args.joined(separator: " ")))
      return
    }
    while let line = readLine() {
      guard let data = line.data(using: .utf8),
            let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let text = req["text"] as? String
      else {
        emit(["id": NSNull(), "ok": false, "error": "bad request", "ms": 0])
        continue
      }
      let list = (req["projects"] as? [String] ?? req["categories"] as? [String]).flatMap { $0.isEmpty ? nil : $0 } ?? defaultProjects
      let names = req["project_names"] as? [String: String] ?? [:]
      var res = await parser.parse(text, projects: list, names: names, prefixes: req["prefixes"] as? [String] ?? [])
      res["id"] = req["id"] ?? NSNull()
      emit(res)
    }
  }
}
