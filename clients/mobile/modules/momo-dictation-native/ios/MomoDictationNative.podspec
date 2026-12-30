Pod::Spec.new do |s|
  s.name           = 'MomoDictationNative'
  s.version        = '1.0.0'
  s.summary        = 'On-device dictation for the oort iOS client (ADR-0232).'
  s.description    = 'Turns speech into text with Apple\'s on-device recognizer and nothing else. It does ' \
                     'not listen when the phone cannot recognize the language by itself, keeps no ' \
                     'sound, and gives the audio session back the way it found it.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFAudio', 'Speech', 'UIKit'

  s.source_files = '**/*.{h,m,mm,swift}'
end
