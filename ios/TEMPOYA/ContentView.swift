import SwiftUI

struct ContentView: View {
    @State private var acceptedAdultConsent = false

    var body: some View {
        ZStack {
            Color(red: 4 / 255, green: 12 / 255, blue: 29 / 255)
                .ignoresSafeArea()

            VStack(spacing: 24) {
                Spacer()

                Text("♡")
                    .font(.system(size: 76, weight: .semibold))
                    .foregroundStyle(Color(red: 239 / 255, green: 63 / 255, blue: 158 / 255))

                Text("Welcome to TEMPOYA")
                    .font(.largeTitle.bold())
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white)

                Text("Your Time. Your Choice.")
                    .font(.title3.weight(.medium))
                    .foregroundStyle(.white.opacity(0.9))

                Text("Real People Real Connections In Real Life.")
                    .font(.body)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white.opacity(0.75))

                Spacer()

                Toggle(isOn: $acceptedAdultConsent) {
                    Text("I confirm that I am 18 years or older.")
                        .foregroundStyle(.white)
                }
                .tint(Color(red: 239 / 255, green: 63 / 255, blue: 158 / 255))

                Button("Get Started") { }
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding()
                    .background(acceptedAdultConsent ? Color(red: 239 / 255, green: 63 / 255, blue: 158 / 255) : .gray)
                    .foregroundStyle(.white)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                    .disabled(!acceptedAdultConsent)

                Button("Sign In") { }
                    .font(.headline)
                    .foregroundStyle(.white)

                Text("Initial native iOS shell — authentication and app services are not connected yet.")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white.opacity(0.55))
                    .padding(.top, 8)
            }
            .padding(24)
        }
    }
}
