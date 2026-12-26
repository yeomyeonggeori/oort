Pod::Spec.new do |s|
  s.name           = 'MomoAnswerStoreNative'
  s.version        = '1.0.0'
  s.summary        = 'Keeps a server answer only when the server said for how long.'
  s.description    = 'Takes the place of URLCache.shared before the first request. Only a GET answered with ' \
                     'a lifetime is kept, without what was sent along with it, and all of it goes when the ' \
                     'person leaves the server. Foundation only, so a simulator CLI can run it.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,mm,swift}'
end
