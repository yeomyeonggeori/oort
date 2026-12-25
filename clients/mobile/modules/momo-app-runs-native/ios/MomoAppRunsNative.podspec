Pod::Spec.new do |s|
  s.name           = 'MomoAppRunsNative'
  s.version        = '1.0.0'
  s.summary        = 'Counts uses of the app and unexpected ends, natively (ADR-0238 D2).'
  s.description    = 'Keeps a mark in a file while the app is in front and removes it when the app ' \
                     'leaves. A mark still there at the next launch is one unexpected end. The ' \
                     'ledger is UIKit-free so a simulator CLI can run it.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,mm,swift}'
end
