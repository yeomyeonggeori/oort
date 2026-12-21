Pod::Spec.new do |s|
  s.name           = 'MomoLiveActivityNative'
  s.version        = '1.0.0'
  s.summary        = 'Shared ActivityAttributes and ActivityKit bridge for the oort iOS client.'
  s.description    = 'Defines MomoWorkActivityAttributes and Codable ContentState shared with the ' \
                     'MomoMobileLiveActivity Widget Extension (LA-P1, ADR-0204 증보 8).'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.weak_frameworks = 'ActivityKit'

  s.source_files = '**/*.{h,m,mm,swift}'
end
