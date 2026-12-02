require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

# Session replay's native half (masked screenshots). Expo autolinking adds it to a development or store build; Expo Go
# and apps without expo-modules-core run the JS alone, which reports replay as unsupported.
Pod::Spec.new do |s|
  s.name           = 'IonBlinkReplay'
  s.version        = package['version']
  s.summary        = 'IonBlink session replay for React Native: masked screenshots of the key window.'
  s.description    = s.summary
  s.license        = package['license']
  s.author         = package['author']
  s.homepage       = package['homepage']
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/Winding-Labs/ionblink-js.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  # WebP frames (ImageIO can't encode WebP); the same libwebp expo-image already brings in through SDWebImageWebPCoder
  s.dependency 'libwebp', '~> 1.0'

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
