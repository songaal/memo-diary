// pllay-translate — Apple's on-device Translation for the Mac app (main.js runs it once per request).
// stdin:  {"text": "...", "source": "en", "target": "ko"}
// stdout: {"text": "..."}  or  {"error": "..."}
// A TranslationSession without a SwiftUI view needs macOS 26.
import Foundation
import Translation

struct Request: Decodable { let text: String; let source: String; let target: String }

func finish(_ result: [String: String]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: result)) ?? Data("{\"error\":\"could not encode the result\"}".utf8)
  FileHandle.standardOutput.write(data)
  exit(result["error"] == nil ? 0 : 1)
}

@available(macOS 26.0, *)
func translate(_ request: Request) async -> [String: String] {
  let source = Locale.Language(identifier: request.source)
  let target = Locale.Language(identifier: request.target)
  switch await LanguageAvailability().status(from: source, to: target) {
  case .installed: break
  case .supported: return ["error": "download English and Korean in System Settings → General → Language & Region → Translation Languages"]
  default: return ["error": "this language pair is not supported"]
  }
  do {
    let response = try await TranslationSession(installedSource: source, target: target).translate(request.text)
    return ["text": response.targetText]
  } catch {
    return ["error": error.localizedDescription]
  }
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let request = try? JSONDecoder().decode(Request.self, from: input) else { finish(["error": "bad request"]) }
if #available(macOS 26.0, *) {
  finish(await translate(request))
} else {
  finish(["error": "needs macOS 26 or later"])
}
